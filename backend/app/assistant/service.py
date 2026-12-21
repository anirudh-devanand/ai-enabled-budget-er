"""Compute facts locally. An opted-in model may select one predefined next step."""

import json
import logging
import uuid
from decimal import Decimal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.models import Conversation, Message
from app.assistant.offline import format_offline_reply, offline_request
from app.assistant.privacy import redact_user_text
from app.assistant.tools import run_tool
from app.connections.service import user_in_household
from app.core.llm import AdviceSignal, ViewChoice, ViewRequest, get_llm_client
from app.users.models import User, utcnow

logger = logging.getLogger(__name__)

_ACTIONS = {
    "compare": "Compare this period with the previous one in Insights to spot changes.",
    "review": "Review transfers and uncategorized purchases in Activity before adjusting your budget.",
    "budget": "Set a monthly target for one category in Budgets and check the amount left each week.",
    "goal": "Choose a goal and check how much you need to set aside each month.",
    "refresh": "Refresh linked accounts to check for missing balances.",
    "reserve": "Check upcoming bills before deciding how much of the surplus to set aside.",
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
    # Recheck consent at the point of use, independent of already-loaded user objects.
    if not await db.scalar(select(User.ai_enabled).where(User.id == user_id)):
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


def _pattern(data: dict[str, str]) -> AdviceSignal | None:
    if "get_budget_status" in data:
        rows = json.loads(data["get_budget_status"])["categories"]
        if rows:
            over = any(Decimal(row["remaining"]) < 0 for row in rows)
            return AdviceSignal(topic="budget", target="over" if over else "within")
    if "get_goal_progress" in data:
        goals = json.loads(data["get_goal_progress"])
        if goals:
            met = all(Decimal(g["current"]) >= Decimal(g["target"]) for g in goals)
            return AdviceSignal(topic="goals", target="reached" if met else "incomplete")
    if "get_cash_summary" in data:
        cash = json.loads(data["get_cash_summary"])
        income, spend = Decimal(cash["income"]), Decimal(cash["spending"])
        if spend or income:
            status = "surplus" if income > spend else "deficit" if income < spend else "even"
            return AdviceSignal(topic="cashflow", cash_flow=status)
    if "get_spending_summary" in data:
        rows = json.loads(data["get_spending_summary"])
        values = [Decimal(r["amount"]) for r in rows]
        if values:
            concentration = "majority" if max(values) * 2 > sum(values) else "distributed"
            return AdviceSignal(topic="spending", concentration=concentration)
    if "get_net_worth" in data:
        totals = json.loads(data["get_net_worth"])["totals"]
        if totals:
            partial = any(v is None for v in totals.values())
            return AdviceSignal(topic="balances", balances="partial" if partial else "complete")
    return None


def _next_step(action: str, pattern: AdviceSignal, data: dict[str, str], by_merchant: bool) -> str:
    if action == "reserve" and pattern.cash_flow != "surplus":
        return ""
    if action == "refresh" and pattern.balances != "partial":
        return ""
    if action == "largest":
        rows = json.loads(data.get("get_spending_summary", "[]"))
        if not rows:
            return ""
        largest = max(rows, key=lambda row: Decimal(row["amount"]))
        total = sum(Decimal(row["amount"]) for row in rows)
        if total <= 0:
            return ""
        share = Decimal(largest["amount"]) / total
        label = "merchant" if by_merchant else "category"
        return (
            f"Your largest {label} was {largest['name']} at {share:.1%} of spending. "
            "Check for one-off purchases before setting a monthly target."
        )
    return _ACTIONS[action]


async def chat(db: AsyncSession, conversation: Conversation, user_text: str) -> Message:
    question = redact_user_text(user_text)
    previous = await db.scalar(
        select(Message.content)
        .where(Message.conversation_id == conversation.id, Message.role == "user")
        .order_by(Message.created_at.desc(), Message.id.desc()).limit(1)
    )
    intent, arguments, tools = offline_request(question, previous or "")
    data = {name: await run_tool(db, conversation.household_id, name, arguments) for name in tools}
    reply = format_offline_reply(intent, arguments, data)
    if data:
        client = await provider_for_user(db, conversation.user_id)
        if client:
            try:
                pattern = _pattern(data)
                if pattern:
                    choice = await client.advice(pattern)
                    if choice:
                        tip = _next_step(choice.action, pattern, data, arguments.get("by_merchant", False))
                        if tip:
                            reply += "\n\n" + tip
            except Exception:
                # Neither a provider error nor a provider response belongs in logs or chat.
                logger.warning("Assistant suggestion unavailable, using the local answer")

    if previous is None and conversation.title == "Chat":
        conversation.title = {
            "help": "Using Woney", "overview": "Financial overview", "goals": "Goal progress",
            "net_worth": "Account balances", "cash_flow": "Cash flow", "budget": "Budget progress",
        }.get(intent, intent.replace("_", " ").capitalize() + " in " + arguments["currency"])
    db.add(Message(conversation_id=conversation.id, role="user", content=question))
    await db.flush()
    assistant = Message(conversation_id=conversation.id, role="assistant", content=reply)
    conversation.updated_at = utcnow()
    db.add(assistant)
    await db.commit()
    await db.refresh(assistant)
    return assistant
