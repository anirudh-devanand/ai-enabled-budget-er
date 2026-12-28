"""Closed, text-free request and response types for optional assistant suggestions."""

import asyncio
import logging
from typing import Literal, TypeVar

import httpx
from pydantic import BaseModel, ConfigDict, Field

from app.core.config import get_settings

logger = logging.getLogger(__name__)


class _ClosedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", frozen=True, revalidate_instances="always")


Intent = Literal[
    "comparison", "share", "trend", "cashflow", "detail", "merchant",
    "category", "monthly", "weekly", "plan", "spending", "income",
]


class ViewRequest(_ClosedModel):
    intent: list[Intent] = Field(max_length=12)


class ViewChoice(_ClosedModel):
    chart: Literal["pie", "bar", "sankey", "list", "line"] | None = None
    group: Literal["merchant", "category", "month", "weekday"] | None = None


class CategorySignal(_ClosedModel):
    kind: Literal[
        "ride", "meal_delivery", "restaurant", "food_market", "food", "retail",
        "streaming", "digital", "transit", "lodging", "utility", "unknown",
    ]
    recurring: bool


class CategoryChoice(_ClosedModel):
    category: Literal[
        "groceries", "dining", "transport", "shopping", "subscriptions",
        "entertainment", "travel", "utilities",
    ] | None


class AdviceSignal(_ClosedModel):
    topic: Literal["cashflow", "spending", "budget", "goals", "balances"]
    cash_flow: Literal["surplus", "deficit", "even"] | None = None
    concentration: Literal["majority", "distributed"] | None = None
    target: Literal["over", "within", "reached", "incomplete"] | None = None
    balances: Literal["partial", "complete"] | None = None


class AdviceChoice(_ClosedModel):
    action: Literal["compare", "largest", "review", "budget", "goal", "refresh", "reserve"]


_VIEW_PROMPT = (
    'Choose a chart and grouping. Respond only with JSON {"chart":..., "group":...}. '
    'Chart must be pie, bar, sankey, list or line. Group must be merchant, category, '
    'month or weekday. Prefer pie for shares, sankey for flows, line for trends, '
    'list for detail and bar for comparisons. Honor explicit groupings.'
)
_ADVICE_PROMPT = (
    'Choose one useful next step for this financial pattern. Return only JSON '
    '{"action":"..."} with one of compare (periods), largest (category share), '
    'review (transactions), budget (targets), goal (progress), refresh (missing '
    'balances), reserve (cash buffer). For goals prefer goal. Use reserve only '
    'for surplus, refresh for partial balances, review for complete balances, '
    'and largest only for spending. Do not return any commentary.'
)
_CATEGORY_PROMPT = (
    'Choose a household spending category from groceries, dining, transport, shopping, '
    'subscriptions, entertainment, travel, utilities or null. Consider whether the '
    'payment recurs. Use null if uncertain. Return only JSON {"category":...}.'
)
_Choice = TypeVar("_Choice", ViewChoice, AdviceChoice, CategoryChoice)


class CloudLlmClient:
    """The transport accepts neither arbitrary messages nor caller-selected tools."""

    async def view(self, request: ViewRequest) -> ViewChoice | None:
        tokens = sorted(set(ViewRequest.model_validate(request).intent))
        if not tokens:
            return None
        return await self._choose(ViewRequest(intent=tokens), ViewChoice)

    async def advice(self, signal: AdviceSignal) -> AdviceChoice | None:
        return await self._choose(AdviceSignal.model_validate(signal), AdviceChoice)

    async def category(self, signal: CategorySignal) -> CategoryChoice | None:
        return await self._choose(CategorySignal.model_validate(signal), CategoryChoice)

    async def _choose(
        self, data: AdviceSignal | ViewRequest | CategorySignal, response_type: type[_Choice]
    ) -> _Choice | None:
        settings = get_settings()
        if settings.public_beta or not settings.llm_outbound_enabled:
            return None
        if type(data) is ViewRequest:
            prompt = _VIEW_PROMPT
        elif type(data) is AdviceSignal:
            prompt = _ADVICE_PROMPT
        elif type(data) is CategorySignal:
            prompt = _CATEGORY_PROMPT
        else:
            raise TypeError("Only structured assistant signals are accepted")
        packet = type(data).model_validate(data).model_dump_json(exclude_none=True)
        schema = response_type.model_json_schema()
        for prop in schema["properties"].values():
            prop.pop("default", None)
        schema["required"] = list(schema["properties"])
        options = {}
        if settings.llm_model == "claude-haiku-5-5":
            options = {
                "thinking": {"type": "disabled"},
                "output_config": {
                    "effort": "low",
                    "format": {"type": "json_schema", "schema": schema},
                },
            }
        try:
            async with asyncio.timeout(5), httpx.AsyncClient(timeout=4, trust_env=False) as client:
                if settings.suggestion_provider == "openai":
                    response = await client.post(
                        "https://api.openai.com/v1/chat/completions",
                        headers={"Authorization": f"Bearer {settings.openai_api_key}"},
                        json={
                            "model": "gpt-4.1-mini", "store": False, "temperature": 0,
                            "max_completion_tokens": 64,
                            "messages": [
                                {"role": "system", "content": prompt},
                                {"role": "user", "content": packet},
                            ],
                            "response_format": {
                                "type": "json_schema",
                                "json_schema": {
                                    "name": response_type.__name__, "strict": True, "schema": schema,
                                },
                            },
                        },
                    )
                    response.raise_for_status()
                    choice, = response.json()["choices"]
                    message = choice["message"]
                    if choice["finish_reason"] != "stop" or message.get("refusal"):
                        return None
                    return response_type.model_validate_json(message["content"])
                response = await client.post(
                    "https://api.anthropic.com/v1/messages",
                    headers={
                        "x-api-key": settings.llm_api_key or "",
                        "anthropic-version": "2023-06-01",
                    },
                    json={
                        "model": settings.llm_model, "max_tokens": 64, **options,
                        "system": prompt, "messages": [{"role": "user", "content": packet}],
                    },
                )
                response.raise_for_status()
                result = response.json()
                if result.get("stop_reason", "end_turn") != "end_turn":
                    return None
                block, = result["content"]
                if block["type"] == "text":
                    return response_type.model_validate_json(block["text"])
        except (TimeoutError, httpx.HTTPError, ValueError, TypeError, KeyError, AttributeError):
            logger.warning("Assistant suggestion unavailable")
        return None


def get_llm_client():
    settings = get_settings()
    if settings.public_beta:
        return None  # Only the metered chat endpoint may call a model.
    if settings.suggestion_provider == "presets":
        from app.assistant.presets import SavedSuggestions

        return SavedSuggestions()
    return CloudLlmClient() if settings.llm_outbound_enabled else None
