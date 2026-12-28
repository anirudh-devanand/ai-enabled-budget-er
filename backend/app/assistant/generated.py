"""Generate an answer from a closed set of signals. Resolve all facts inside Woney."""

import asyncio
import json
import re
import uuid
from collections import deque
from dataclasses import dataclass
from time import monotonic
from typing import Literal

import httpx
from fastapi import HTTPException
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.core.ai_budget import reserve_chat_request
from app.core.config import get_settings
from app.users.models import User

_MODEL = "gpt-6-luna"
_URL = "https://api.openai.com/v1/chat/completions"
_MAX_BYTES = 4096
_MAX_OUTPUT_TOKENS = 384

# Both keys and values cross a model boundary. Do not accept arbitrary strings,
# even from an internal caller that already redacted the user question.
Topic = Literal[
    "spending", "cash_flow", "income", "savings", "balances", "budget", "goals",
    "financial_overview", "emergency_fund", "debt_repayment", "budgeting", "saving",
]
Aim = Literal[
    "summarize", "compare", "prioritize", "reduce", "explain", "break_down", "daily_average",
    "what_if", "check_progress", "find_largest", "share", "estimate_room", "learn",
]
Finding = Literal[
    "surplus", "deficit", "even", "higher", "lower", "unchanged", "over_target",
    "within_targets", "goals_met", "goals_open", "concentrated", "distributed",
    "selected_merchant", "selected_category", "by_merchant", "by_category", "partial",
    "weekends", "weekdays", "periods_of_different_lengths", "no_income",
    "first_higher", "first_lower", "equal", "category_excludes_merchant",
]
Fact = Literal[
    "PERIOD", "SUBJECT", "SPENT", "DAILY", "INCOME", "NET", "SAVINGS_RATE", "SPENDING_RATE", "SHARE",
    "LARGEST", "BREAKDOWN", "EARLIER_PERIOD", "EARLIER_SPENT", "EARLIER_INCOME",
    "EARLIER_NET", "DIFFERENCE", "CHANGE_RATE", "REDUCTION", "FREED", "REVISED_SPEND",
    "BALANCES", "ACCOUNTS", "TARGET", "REMAINING", "OVERAGE", "GOALS", "OTHER_SUBJECT", "OTHER_SPENT",
]


class Brief(BaseModel):
    """Only this schema and the fixed instructions may be sent to OpenAI."""

    model_config = ConfigDict(extra="forbid", frozen=True, revalidate_instances="always")
    topic: Topic
    aim: Aim
    observations: tuple[Finding, ...]
    required: tuple[Fact, ...]
    optional: tuple[Fact, ...]


class Answer(BaseModel):
    model_config = ConfigDict(extra="forbid")
    answer: str = Field(strict=True)


@dataclass(frozen=True)
class Evidence:
    # Never serialize the enclosing object. The right hand values include local
    # amounts and display labels and are used only after inference.
    brief: Brief
    values: dict[Fact, str]


_SYSTEM = (
    "Write a personal finance answer in natural, concise English for this specific brief. "
    "Respond to its aim directly. Explain one useful implication of the observations or "
    "a practical next step, without assuming causes or inventing details. For learn, "
    "explain the topic without implying you saw any records. Use plain text only. "
    "Insert every required fact exactly once as an uppercase token in square brackets "
    "like [SPENT]. Include optional tokens only if useful. The app inserts exact values. "
    "PERIOD and EARLIER_PERIOD are date ranges. SPENT belongs to SUBJECT and OTHER_SPENT "
    "to OTHER_SUBJECT. LARGEST includes a label and amount. Higher and lower refer to the "
    "current period vs the earlier one, first_higher and first_lower to SUBJECT vs OTHER_SUBJECT. "
    "BREAKDOWN, GOALS, BALANCES and ACCOUNTS are lists. DIFFERENCE is an absolute gap. "
    "Budget BREAKDOWN lists over-target categories, while REMAINING is the combined amount left. "
    "SPENDING_RATE and SAVINGS_RATE use income as denominator, SHARE uses all spending. "
    "Flag unequal periods. Use qualified language about recorded activity, not predictions. "
    "Use no other brackets, numbers, currencies, names, links or estimates. "
    "Do not give investment, tax or loan recommendations. Never claim to have made a change. "
    "Stay under a hundred words."
)


def _payload(brief: Brief) -> bytes:
    packet = Brief.model_validate(brief).model_dump_json()
    body = {
        "model": _MODEL,
        "store": False,
        "service_tier": "default",
        "reasoning_effort": "none",
        "max_completion_tokens": _MAX_OUTPUT_TOKENS,
        "messages": [{"role": "system", "content": _SYSTEM}, {"role": "user", "content": packet}],
        "response_format": {"type": "json_schema", "json_schema": {
            "name": "budget_answer", "strict": True, "schema": Answer.model_json_schema(),
        }},
    }
    data = json.dumps(body, ensure_ascii=True, separators=(",", ":")).encode("ascii")
    if len(data) > _MAX_BYTES:
        raise ValueError("Assistant request is too large")
    return data


_TOKEN = re.compile(r"\[([A-Z_]+)\]")
_UNGROUNDED = re.compile(
    r"[\d\[\]<>{}$€£¥%#@]|https?:|www\.|\b(?:cad|usd|eur|dollars?|cents?|percent|"
    r"thousand|million|billion|hundred|guaranteed|guarantee|wire|crypto|bitcoin|"
    r"two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozen|half|double|triple)\b",
    re.I,
)


def _render(text: str, evidence: Evidence) -> str:
    text = text.strip()
    rest = _TOKEN.sub("", text)
    tokens = _TOKEN.findall(text)
    if (
        len(text) > 1500 or len(rest.strip()) < 8 or _UNGROUNDED.search(rest)
        or any(tokens.count(key) != 1 for key in evidence.brief.required)
        or set(tokens) - set(evidence.values)
        or any(not c.isprintable() and c != "\n" for c in rest)
    ):
        raise ValueError("Ungrounded answer")
    # Single pass. A category named '[INCOME]' can never expand into another fact.
    return _TOKEN.sub(lambda m: evidence.values[m[1]], text)


def failure(code: str, status: int = 503) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code})


# Limit rapid requests per authenticated user. The separate durable ledger is
# authoritative for all spend, including after restarts and across instances.
_attempts: dict[uuid.UUID, deque[float]] = {}


def _limit(user_id: uuid.UUID) -> None:
    cutoff = monotonic() - 60
    for key, hits in list(_attempts.items()):
        if hits[-1] < cutoff:
            del _attempts[key]
    hits = _attempts.setdefault(user_id, deque())
    while hits and hits[0] < cutoff:
        hits.popleft()
    if len(hits) >= 8:
        raise failure("AI_LIMIT_REACHED", 429)
    hits.append(monotonic())


async def consent(db: AsyncSession, user_id: uuid.UUID) -> None:
    settings = get_settings()
    if settings.suggestion_provider != "openai" or not settings.openai_api_key:
        raise failure("AI_UNAVAILABLE")
    if not await db.scalar(select(User.ai_chat_consent).where(
        User.id == user_id, User.ai_provider == "openai", User.ai_enabled.is_(True),
    )):
        raise failure("AI_CONSENT_REQUIRED", 409)


async def generate(db: AsyncSession, user_id: uuid.UUID, evidence: Evidence) -> str:
    data = _payload(evidence.brief)
    await consent(db, user_id)
    _limit(user_id)
    settings = get_settings()
    # Reserve before sending. Timeout, refusal and invalid output are never
    # retried or refunded because the provider may already have billed them.
    await reserve_chat_request(db)
    try:
        async with asyncio.timeout(16), httpx.AsyncClient(
            timeout=15, trust_env=False, follow_redirects=False
        ) as client:
            response = await client.post(_URL, content=data, headers={
                "Authorization": f"Bearer {settings.openai_api_key}",
                "Content-Type": "application/json",
            })
            if response.status_code == 429:
                raise failure("AI_LIMIT_REACHED", 429)
            response.raise_for_status()
            body = response.json()
            choice, = body["choices"]
            message = choice["message"]
            if (
                not re.fullmatch(_MODEL + r"(?:-\d{4}-\d{2}-\d{2})?", body.get("model", ""))
                or choice.get("finish_reason") != "stop"
                or message.get("refusal") or message.get("tool_calls")
            ):
                raise ValueError("Incomplete or unexpected completion")
            answer = Answer.model_validate_json(message["content"])
            return _render(answer.answer, evidence)
    except (TimeoutError, httpx.HTTPError, TypeError, KeyError, ValueError, AttributeError):
        # Keep provider errors, payloads, and malformed completions out of logs.
        raise failure("AI_UNAVAILABLE") from None
