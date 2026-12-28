"""Local household reporting tools. Their outputs stay on the Woney server."""

from __future__ import annotations

import json
import re
import uuid
from datetime import date, timedelta
from decimal import Decimal
from typing import Any

from sqlalchemy import extract, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant.privacy import redact_user_text, sanitize_tool_payload
from app.budgets import service as budget_service
from app.connections.models import Account, BankConnection, Transaction
from app.connections.reporting import cash_scope
from app.core.security import decrypt_field
from app.enrichment.models import Category, Merchant, TransactionEnrichment
from app.enrichment.normalize import prettify_descriptor
from app.metrics import service as metrics_service
from app.planner import service as planner_service
from app.planner.engine import simulate_scenario


def _local_json(tool_name: str, data: Any) -> str:
    return json.dumps(sanitize_tool_payload(tool_name, data), default=str)


async def run_tool(
    db: AsyncSession, household_id: uuid.UUID, name: str, arguments: dict[str, Any]
) -> str:
    """Return local JSON for the named tool."""
    currency = str(arguments.get("currency", "CAD")).upper()
    if not re.fullmatch(r"[A-Z]{3}", currency):
        raise ValueError("Use a three-letter currency code")
    if name == "get_net_worth":
        return _local_json(name, await metrics_service.net_worth(db, household_id))
    if name in {"get_cash_summary", "get_spending_summary"}:
        days = int(arguments.get("days", 30))
        if not 1 <= days <= 366:
            raise ValueError("Use between 1 and 366 days")
        end = arguments.get("end", date.today())
        start = end - timedelta(days=days - 1)
        scope = cash_scope(household_id, currency, start)
        base = (
            select(Transaction)
            .join(Account, Account.id == Transaction.account_id)
            .join(BankConnection, BankConnection.id == Account.connection_id)
            .where(scope, Transaction.date <= end)
        )
        if arguments.get("day_group") in {"weekdays", "weekends"}:
            weekend = extract("dow", Transaction.date).in_((0, 6))
            base = base.where(weekend if arguments["day_group"] == "weekends" else ~weekend)
        if name == "get_cash_summary":
            income, spending = (await db.execute(base.with_only_columns(
                func.sum(Transaction.amount).filter(Transaction.amount > 0),
                func.sum(Transaction.amount).filter(Transaction.amount < 0),
            ))).one()
            return json.dumps({"income": str(income or 0), "spending": str(abs(spending or 0))})
        by_merchant = arguments.get("by_merchant", False)
        if by_merchant and arguments.get("search_labels"):
            # Unenriched descriptions are encrypted individually. Use the same local
            # display label as Activity without including raw descriptions in the report.
            rows = await db.execute(
                base.outerjoin(TransactionEnrichment, Transaction.id == TransactionEnrichment.transaction_id)
                .outerjoin(Merchant, TransactionEnrichment.merchant_id == Merchant.id)
                .where(Transaction.amount < 0)
                .with_only_columns(Merchant.name, Transaction.raw_description, Transaction.amount)
                .select_from(Transaction)
            )
            totals: dict[str, Decimal] = {}
            for merchant, encrypted, amount in rows:
                label = merchant
                if not label:
                    plain = decrypt_field(encrypted)
                    if not plain or plain.startswith("enc:v1:"):
                        continue
                    label = prettify_descriptor(redact_user_text(plain))
                totals[label] = totals.get(label, Decimal(0)) - amount
            return _local_json(name, [
                {"name": label, "currency": currency, "amount": amount}
                for label, amount in totals.items()
            ])
        group = Merchant if by_merchant else Category
        key = TransactionEnrichment.merchant_id if by_merchant else TransactionEnrichment.category_id
        amounts = func.sum(Transaction.amount)
        grouped = base.outerjoin(TransactionEnrichment, Transaction.id == TransactionEnrichment.transaction_id)
        # A category compared with one merchant excludes just that merchant,
        # using the actual transaction categories rather than assuming a match.
        if not by_merchant and arguments.get("exclude_merchant"):
            exclude = arguments["exclude_merchant"]
            names = ["Amazon", "Amazon Prime"] if exclude == "Amazon" else [exclude]
            grouped = grouped.outerjoin(Merchant, TransactionEnrichment.merchant_id == Merchant.id).where(
                Merchant.name.is_(None) | Merchant.name.not_in(names)
            )
        rows = await db.execute(
            grouped.outerjoin(group, key == group.id)
            .where(Transaction.amount < 0)
            .with_only_columns(group.name, amounts)
            .select_from(Transaction)
            .group_by(group.name)
            .order_by(amounts, group.name)
        )
        missing = "Unknown merchant" if by_merchant else "Uncategorized"
        return _local_json(name, [
            {"name": label or missing, "currency": currency, "amount": -amount}
            for label, amount in rows
        ])
    if name == "get_budget_status":
        budgets = await budget_service.list_budgets(db, household_id)
        budget = next((b for b in reversed(budgets) if b.currency == currency), None)
        if budget is None:
            return _local_json(name, {"currency": currency, "categories": []})
        status = await budget_service.budget_status(db, budget)
        cat_ids = [row["category_id"] for row in status]
        names: dict[uuid.UUID, str] = {}
        if cat_ids:
            result = await db.execute(select(Category).where(
                Category.id.in_(cat_ids),
                Category.household_id.is_(None) | (Category.household_id == household_id),
            ))
            names = {c.id: c.name for c in result.scalars()}
        safe_cats = [
            {
                "name": names.get(row["category_id"], "Category"),
                "target": row["target"],
                "spent": row["actual"],
                "remaining": row["remaining"],
            }
            for row in status
        ]
        return _local_json(name, {"currency": currency, "categories": safe_cats})
    if name == "get_goal_progress":
        goals = await planner_service.list_goals(db, household_id)
        out = []
        for g in goals:
            plan = await planner_service.latest_plan(db, g.id)
            out.append(
                {
                    "name": g.name,
                    "currency": g.currency,
                    "type": g.type,
                    "target": g.target_amount,
                    "current": g.current_amount,
                    "plan_summary": plan.summary if plan else None,
                }
            )
        return _local_json(name, out)
    if name == "simulate_scenario":
        surplus = await planner_service.monthly_surplus(db, household_id, currency=currency)
        new = simulate_scenario(
            surplus,
            Decimal(str(arguments.get("income_delta") or 0)),
            Decimal(str(arguments.get("expense_delta") or 0)),
        )
        return _local_json(
            name, {"currency": currency, "current_surplus": surplus, "scenario_surplus": new}
        )
    return _local_json(name, {"error": f"Unknown tool {name}"})
