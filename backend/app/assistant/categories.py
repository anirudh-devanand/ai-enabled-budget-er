"""Read-only suggestions for one authorized transaction, separate from import."""

import logging
import re
import uuid
from typing import Literal

from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.service import provider_for_user
from app.connections.models import Transaction
from app.core.config import get_settings
from app.core.llm import CategorySignal
from app.core.security import decrypt_field
from app.enrichment.models import Category, CategoryRule, TransactionEnrichment
from app.enrichment.normalize import normalize_descriptor
from app.enrichment.rules import match_global_rule

logger = logging.getLogger(__name__)


class Suggestion(BaseModel):
    category_id: uuid.UUID | None
    source: Literal["rule", "local", "model", "preset"]


# Most specific patterns first. Only the fixed kind and recurring flag can leave Woney.
_PATTERNS = (
    (r"\b(?:UBER\s*\*?\s*(?:CANADA\s*)?EATS|DOOR\s*DASH|SKIP\s*(?:THE\s*)?DISHES|MEAL DELIVERY)\b", "meal_delivery"),
    (r"\b(?:UBER|LYFT|TAXI|CAB|RIDESHARE)\b", "ride"),
    (r"\b(?:RESTAURANT|CAFE|COFFEE|PIZZA|BISTRO|BAKERY|SUSHI|DINER)\b", "restaurant"),
    (r"\b(?:GROCERY|GROCERIES|SUPERMARKET|FARMERS MARKET)\b", "food_market"),
    (r"\b(?:STREAMING|NETFLIX|SPOTIFY|YOUTUBE|DISNEY PLUS)\b", "streaming"),
    (r"\b(?:DIGITAL|SOFTWARE|CLOUD STORAGE|ONLINE SERVICE)\b", "digital"),
    (r"\b(?:TRANSIT|METRO FARE|PARKING|BUS FARE)\b", "transit"),
    (r"\b(?:HOTEL|HOSTEL|RESORT|MOTEL)\b", "lodging"),
    (r"\b(?:ELECTRICITY|WATER BILL|BROADBAND|INTERNET BILL)\b", "utility"),
    (r"\b(?:RETAIL|BOOKSTORE|CLOTHING|DEPARTMENT STORE)\b", "retail"),
    (r"\bFOOD\b", "food"),
)
# A valid JSON reply must also make sense for the signal. First option is the local default.
_OPTIONS = {
    "meal_delivery": ("dining", "groceries"),
    "ride": ("transport",),
    "restaurant": ("dining",),
    "food_market": ("groceries",),
    "food": ("groceries", "dining"),
    "streaming": ("subscriptions", "entertainment"),
    "digital": ("shopping", "subscriptions", "entertainment"),
    "retail": ("shopping",),
    "transit": ("transport",),
    "lodging": ("travel",),
    "utility": ("utilities",),
    "unknown": ("subscriptions", "utilities"),
}
_SIGNALS = {
    "dining": "restaurant",
    "groceries": "food_market",
    "shopping": "retail",
    "transport": "transit",
    "utilities": "utility",
}


async def suggest_category(
    db: AsyncSession, user_id: uuid.UUID, household_id: uuid.UUID, transaction: Transaction
) -> Suggestion:
    visible = Category.household_id.is_(None) | (Category.household_id == household_id)
    existing = await db.scalar(
        select(Category.id)
        .join(TransactionEnrichment, TransactionEnrichment.category_id == Category.id)
        .where(
            TransactionEnrichment.transaction_id == transaction.id, visible,
            TransactionEnrichment.stage.in_(("user_rule", "user_correction"))
            | (Category.household_id == household_id),
        )
    )
    if existing:
        return Suggestion(category_id=existing, source="rule")

    description = decrypt_field(transaction.raw_description) or ""
    normalized = normalize_descriptor(description)
    learned = await db.scalar(
        select(Category.id)
        .join(CategoryRule, CategoryRule.category_id == Category.id)
        .where(
            CategoryRule.household_id == household_id, visible,
            CategoryRule.normalized_pattern == normalized,
        )
    )
    if learned:
        return Suggestion(category_id=learned, source="rule")

    rule = match_global_rule(normalized)
    slug = rule.category_slug if rule else None
    source = "local"
    if transaction.amount < 0 and slug not in {
        "income", "transfers", "fees", "housing", "health",
    }:
        recurring = bool(re.search(
            r"\b(?:RECURRING|MONTHLY|SUBSCRIPTION|MEMBERSHIP|AUTO ?PAY)\b", description, re.I
        ))
        kind = next(
            (kind for regex, kind in _PATTERNS if re.search(regex, normalized)),
            _SIGNALS.get(slug, "unknown"),
        )
        # A named membership can include the brand's primary service, e.g. ride passes.
        if (kind != "unknown" or recurring) and (not slug or slug in _OPTIONS[kind]):
            options = _OPTIONS[kind]
            if slug is None and kind not in {"food", "unknown"}:
                slug = "subscriptions" if recurring and kind == "digital" else options[0]
            client = await provider_for_user(db, user_id)
            if client:
                try:
                    choice = await client.category(CategorySignal(kind=kind, recurring=recurring))
                    if choice and choice.category in options:
                        slug = choice.category
                        source = "preset" if get_settings().suggestion_provider == "presets" else "model"
                except Exception:
                    logger.warning("Category suggestion unavailable, using local rules")
    elif transaction.amount >= 0 and slug != "transfers":
        # A positive entry could be a refund. Do not infer an income source from its sign.
        slug = slug if slug == "income" else None

    category_id = None
    if slug:
        category_id = await db.scalar(
            select(Category.id).where(Category.household_id.is_(None), Category.slug == slug)
        )
    return Suggestion(category_id=category_id, source=source if category_id else "local")
