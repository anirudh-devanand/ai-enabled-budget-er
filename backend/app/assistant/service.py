"""Compute facts inside Woney. A separately opted-in model may explain them."""

import logging
import uuid
from decimal import Decimal
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.models import Conversation, Message
from app.assistant.offline import OfflineReply, offline_request, prepare_reply
from app.assistant.privacy import redact_user_text
from app.assistant.tools import run_tool
from app.connections.service import user_in_household
from app.core.config import get_settings
from app.core.llm import AdviceSignal, ViewChoice, ViewRequest, get_llm_client
from app.users.models import User, utcnow

logger = logging.getLogger(__name__)

_ACTIONS = {
    "spending": {
        "compare": "Compare these purchases with the previous period in Insights.",
        "review": "Check these purchases in Activity for recurring charges or one-off expenses.",
        "budget": "Use your usual spending to set a monthly target for one category.",
    },
    "cashflow": {
        "compare": "Compare income and spending with the previous period in Insights.",
        "review": "Check Activity for transfers counted as income or spending.",
        "budget": "Check which spending categories have the most room for adjustments.",
    },
    "budget": {
        "compare": "Compare this month’s spending with last month’s before changing a target.",
        "review": "Review the purchases in each category before adjusting its target.",
        "budget": "Check how much is left in each category against your upcoming bills.",
    },
    "goals": {
        "review": "Check each goal’s saved amount against your latest contributions.",
    },
    "balances": {
        "review": "Check when each linked account last updated before comparing balances.",
    },
}


async def get_conversation_for_user(
    db: AsyncSession, conversation_id: uuid.UUID, user_id: uuid.UUID
) -> Conversation | None:
    convo = await db.get(Conversation, conversation_id)
    if convo is None or convo.user_id != user_id:
        return None
    if not await user_in_household(db, user_id, convo.household_id):
        return None
    return convo


async def list_messages(db: AsyncSession, conversation_id: uuid.UUID) -> list[Message]:
    rows = await db.scalars(
        select(Message)
        .where(Message.conversation_id == conversation_id, Message.role.in_(["user", "assistant"]))
        .order_by(Message.created_at, Message.id)
    )
    return list(rows)


async def provider_for_user(db: AsyncSession, user_id: uuid.UUID):
    if get_settings().public_beta:
        # Paid model access in the beta is confined to metered, opted-in chat.
        return None
    # Recheck consent at the point of use, independent of already-loaded user objects.
    provider = get_settings().suggestion_provider
    if not provider or not await db.scalar(select(User.ai_enabled).where(
        User.id == user_id, User.ai_provider == provider,
    )):
        return None
    return get_llm_client()


async def choose_view(db: AsyncSession, user_id: uuid.UUID, request: ViewRequest) -> ViewChoice:
    client = await provider_for_user(db, user_id)
    if client and request.intent:
        try:
            choice = await client.view(request)
            if choice:
                return choice
        except Exception:
            logger.warning("Chart suggestion unavailable")
    return ViewChoice()


def _pattern(data: dict[str, Any]) -> AdviceSignal | None:
    if "get_budget_status" in data:
        rows = data["get_budget_status"]["categories"]
        if rows:
            over = any(Decimal(row["remaining"]) < 0 for row in rows)
            return AdviceSignal(topic="budget", target="over" if over else "within")
    if "get_goal_progress" in data:
        goals = data["get_goal_progress"]
        if goals:
            met = all(Decimal(g["current"]) >= Decimal(g["target"]) for g in goals)
            return AdviceSignal(topic="goals", target="reached" if met else "incomplete")
    if "get_cash_summary" in data:
        cash = data["get_cash_summary"]
        income, spend = Decimal(cash["income"]), Decimal(cash["spending"])
        if spend or income:
            status = "surplus" if income > spend else "deficit" if income < spend else "even"
            return AdviceSignal(topic="cashflow", cash_flow=status)
    if "get_spending_summary" in data:
        rows = data["get_spending_summary"]
        values = [Decimal(r["amount"]) for r in rows]
        if values:
            concentration = "majority" if max(values) * 2 > sum(values) else "distributed"
            return AdviceSignal(topic="spending", concentration=concentration)
    if "get_net_worth" in data:
        totals = data["get_net_worth"]["totals"]
        if totals:
            partial = any(v is None for v in totals.values())
            return AdviceSignal(topic="balances", balances="partial" if partial else "complete")
    return None


def _next_step(action: str, pattern: AdviceSignal, reply: OfflineReply, by_merchant: bool) -> str:
    if action == "reserve" and pattern.cash_flow == "surplus":
        return "Check upcoming bills before deciding how much of the surplus to set aside."
    if action == "refresh" and pattern.balances == "partial":
        return "If a balance is still missing after a sync, check the bank connection."
    if action == "goal" and pattern.topic == "goals":
        if pattern.target == "reached":
            return "You’ve reached your targets. Review your goals before setting a new one."
        return "Check how much you need to set aside each month for your remaining goals."
    if action == "largest" and pattern.topic == "spending":
        rows = reply.data["get_spending_summary"]
        # A single selected group would misleadingly appear to be 100% of all spending.
        if not rows or (reply.narrowed and len(rows) == 1):
            return ""
        largest = max(rows, key=lambda row: Decimal(row["amount"]))
        total = sum(Decimal(row["amount"]) for row in rows)
        if total <= 0:
            return ""
        share = Decimal(largest["amount"]) / total
        label = "merchant" if by_merchant else "category"
        scope = "matching spending" if reply.narrowed else "spending"
        return (
            f"Your largest {label} was {largest['name']} at {share:.1%} of {scope}. "
            "Check for one-off purchases before setting a monthly target."
        )
    return _ACTIONS.get(pattern.topic, {}).get(action, "")


async def chat(db: AsyncSession, conversation: Conversation, user_text: str) -> Message:
    question = redact_user_text(user_text)
    if get_settings().public_beta:
        from app.assistant.evidence import evidence_for
        from app.assistant.generated import consent, generate

        await consent(db, conversation.user_id)
        recent = await db.scalars(
            select(Message.content)
            .where(Message.conversation_id == conversation.id, Message.role == "user")
            .order_by(Message.created_at.desc(), Message.id.desc()).limit(5)
        )
        history = list(recent)
        evidence = await evidence_for(db, conversation.household_id, question, history)
        reply = await generate(db, conversation.user_id, evidence)
        if not history and conversation.title == "Chat":
            conversation.title = evidence.brief.topic.replace("_", " ").capitalize()
        return await _store_turn(db, conversation, question, reply, "ai_answer")
    return await _legacy_chat(db, conversation, question)


async def _legacy_chat(db: AsyncSession, conversation: Conversation, question: str) -> Message:
    """Existing development-only calculation and suggestion fixtures."""
    previous = await db.scalar(
        select(Message.content)
        .where(Message.conversation_id == conversation.id, Message.role == "user")
        .order_by(Message.created_at.desc(), Message.id.desc()).limit(1)
    )
    intent, arguments, tools = offline_request(question, previous or "")
    data = {name: await run_tool(db, conversation.household_id, name, arguments) for name in tools}
    report = prepare_reply(intent, arguments, data)
    reply = report.text
    tip = ""
    try:
        pattern = _pattern(report.data)
        if pattern:
            client = await provider_for_user(db, conversation.user_id)
            if client:
                choice = await client.advice(pattern)
                if choice:
                    action = choice.action
                    if (get_settings().suggestion_provider == "presets" and pattern.topic == "spending"
                            and len(report.data["get_spending_summary"]) == 1):
                        action = "review"
                    tip = _next_step(action, pattern, report, arguments["by_merchant"])
    except Exception:
        # Neither a provider error nor a provider response belongs in logs or chat.
        logger.warning("Assistant suggestion unavailable, using the local answer")
    source = None
    if tip:
        source = "preset_suggestion" if get_settings().suggestion_provider == "presets" else "ai_suggestion"
        reply += "\n\n" + tip

    if previous is None and conversation.title == "Chat":
        conversation.title = {
            "help": "Using Woney", "overview": "Financial overview", "goals": "Goal progress",
            "net_worth": "Account balances", "cash_flow": "Cash flow", "budget": "Budget progress",
        }.get(intent, intent.replace("_", " ").capitalize() + " in " + arguments["currency"])
    return await _store_turn(db, conversation, question, reply, source)


async def _store_turn(
    db: AsyncSession, conversation: Conversation, question: str, reply: str, source: str | None
) -> Message:
    db.add(Message(conversation_id=conversation.id, role="user", content=question))
    await db.flush()
    assistant = Message(
        conversation_id=conversation.id, role="assistant", content=reply,
        tool_name=source,
    )
    conversation.updated_at = utcnow()
    db.add(assistant)
    await db.commit()
    await db.refresh(assistant)
    return assistant
