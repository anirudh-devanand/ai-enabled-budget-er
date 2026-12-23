import uuid
from datetime import date, timedelta
from decimal import Decimal

from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.connections.models import Account, BankConnection, Transaction
from app.connections.reporting import cash_scope
from app.connections.service import reported_balance
from app.enrichment.models import Category, Merchant, TransactionEnrichment
from app.enrichment.rules import DEFAULT_CATEGORIES


async def net_worth(db: AsyncSession, household_id: uuid.UUID, currency: str = "CAD") -> dict:
    """Report each currency independently. A partial sum is not a total."""
    result = await db.execute(
        select(Account, BankConnection)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(
            BankConnection.household_id == household_id,
            BankConnection.status != "disconnected",
            Account.hidden.is_(False),
        )
        .order_by(Account.created_at)
    )
    totals: dict[str, Decimal | None] = {}
    accounts = []
    for account, bank in result.all():
        code = account.currency
        balance = reported_balance(account, bank)
        accounts.append({
            "id": account.id, "name": account.nickname or account.name, "type": account.type,
            "balance": balance, "currency": code, "provider": bank.provider,
            "last_synced_at": bank.last_synced_at, "sync_status": bank.status,
        })
        if bank.provider == "csv" and balance is None:
            continue
        subtotal = totals.get(code, Decimal(0))
        if balance is None or subtotal is None or code == "XXX":
            totals[code] = None
        else:
            totals[code] = subtotal + balance
    return {
        "total": totals.get(currency), "currency": currency,
        "totals": totals, "accounts": accounts,
    }


async def cash_flow(
    db: AsyncSession, household_id: uuid.UUID, days: int = 90, currency: str = "CAD"
) -> list[dict]:
    start = date.today() - timedelta(days=days - 1)
    result = await db.execute(
        select(
            Transaction.date,
            func.sum(Transaction.amount).filter(Transaction.amount > 0),
            func.sum(Transaction.amount).filter(Transaction.amount < 0),
        )
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(cash_scope(household_id, currency, start))
        .group_by(Transaction.date)
        .order_by(Transaction.date)
    )
    rows = []
    for day, income, spend in result.all():
        income = Decimal(income or 0)
        spend = Decimal(spend or 0)
        rows.append(
            {
                "date": day,
                "currency": currency,
                "income": income,
                "spending": abs(spend),
                "net": income + spend,
            }
        )
    return rows


async def spending_by_category(
    db: AsyncSession, household_id: uuid.UUID, days: int = 30, currency: str = "CAD"
) -> list[dict]:
    start = date.today() - timedelta(days=days - 1)
    result = await db.execute(
        select(Category.id, Category.name, func.sum(Transaction.amount))
        .join(TransactionEnrichment, TransactionEnrichment.category_id == Category.id)
        .join(Transaction, Transaction.id == TransactionEnrichment.transaction_id)
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(
            cash_scope(household_id, currency, start),
            Transaction.amount < 0,
        )
        .group_by(Category.id, Category.name)
        .order_by(func.sum(Transaction.amount))
    )
    return [
        {"category_id": cid, "name": name, "currency": currency, "amount": abs(Decimal(total or 0))}
        for cid, name, total in result.all()
    ]


async def income_by_category(
    db: AsyncSession, household_id: uuid.UUID, days: int = 30, currency: str = "CAD"
) -> list[dict]:
    start = date.today() - timedelta(days=days - 1)
    result = await db.execute(
        select(Category.id, Category.name, func.sum(Transaction.amount))
        .join(TransactionEnrichment, TransactionEnrichment.category_id == Category.id)
        .join(Transaction, Transaction.id == TransactionEnrichment.transaction_id)
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(
            cash_scope(household_id, currency, start),
            Transaction.amount > 0,
        )
        .group_by(Category.id, Category.name)
        .order_by(func.sum(Transaction.amount).desc())
    )
    return [
        {"category_id": cid, "name": name, "currency": currency, "amount": Decimal(total or 0)}
        for cid, name, total in result.all()
    ]


async def period_summary(
    db: AsyncSession, household_id: uuid.UUID, days: int = 30, currency: str = "CAD"
) -> dict:
    """Income, spending and net cash flow, including uncategorized transactions."""
    start = date.today() - timedelta(days=days - 1)
    result = await db.execute(
        select(
            func.coalesce(func.sum(Transaction.amount).filter(Transaction.amount > 0), 0),
            func.coalesce(func.sum(Transaction.amount).filter(Transaction.amount < 0), 0),
        )
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(cash_scope(household_id, currency, start))
    )
    income, spend = result.one()
    income_total = Decimal(income or 0)
    spending_total = abs(Decimal(spend or 0))
    return {
        "days": days,
        "income_total": income_total,
        "spending_total": spending_total,
        "net": income_total - spending_total,
        "currency": currency,
    }


async def spending_by_merchant(
    db: AsyncSession, household_id: uuid.UUID, days: int = 30, limit: int = 20, currency: str = "CAD"
) -> list[dict]:
    start = date.today() - timedelta(days=days - 1)
    result = await db.execute(
        select(Merchant.id, Merchant.name, func.sum(Transaction.amount))
        .join(TransactionEnrichment, TransactionEnrichment.merchant_id == Merchant.id)
        .join(Transaction, Transaction.id == TransactionEnrichment.transaction_id)
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(
            cash_scope(household_id, currency, start),
            Transaction.amount < 0,
        )
        .group_by(Merchant.id, Merchant.name)
        .order_by(func.sum(Transaction.amount))
        .limit(limit)
    )
    return [
        {"merchant_id": mid, "name": name, "currency": currency, "amount": abs(Decimal(total or 0))}
        for mid, name, total in result.all()
    ]


async def sankey_flow(
    db: AsyncSession, household_id: uuid.UUID, days: int = 30, currency: str = "CAD"
) -> dict:
    """Balance gross inflows and outflows through a single cash-flow node."""
    start = date.today() - timedelta(days=days - 1)
    # Keep the ownership check in the outer join so an unrecognized category
    # still contributes to totals without exposing a different household's labels.
    labels = dict(DEFAULT_CATEGORIES)
    visible = (Category.household_id == household_id) | (
        Category.household_id.is_(None) & Category.slug.in_(labels.keys())
    )
    rows = await db.execute(
        select(
            Category.slug, Category.name, Category.household_id,
            func.sum(Transaction.amount).filter(Transaction.amount > 0),
            func.sum(Transaction.amount).filter(Transaction.amount < 0),
        )
        .select_from(Transaction)
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .outerjoin(TransactionEnrichment, TransactionEnrichment.transaction_id == Transaction.id)
        .outerjoin(Category, (Category.id == TransactionEnrichment.category_id) & visible)
        .where(cash_scope(household_id, currency, start))
        .group_by(Category.slug, Category.name, Category.household_id)
        .order_by(Category.name, Category.slug)
    )
    incoming = []
    outgoing = []
    for index, (slug, name, owner, income, expense) in enumerate(rows):
        if owner is not None:
            # Only the display name belongs in the graph, not a private slug or database ID.
            key, label = f"custom-{index}", name
        else:
            key, label = slug or "uncategorized", labels.get(slug, "Uncategorized")
        if income:
            incoming.append({
                "id": f"in:{key}", "label": label, "kind": "income", "value": income,
            })
        if expense:
            outgoing.append({
                "id": f"cat:{key}", "label": label, "kind": "spending", "value": -expense,
            })

    income_total = sum((node["value"] for node in incoming), Decimal(0))
    spending_total = sum((node["value"] for node in outgoing), Decimal(0))
    net = income_total - spending_total
    if net > 0:
        outgoing.append({"id": "surplus", "label": "Surplus", "kind": "surplus", "value": net})
    elif net < 0:
        incoming.append({"id": "deficit", "label": "Deficit", "kind": "deficit", "value": -net})

    nodes = []
    links = []
    if incoming:
        for side in (incoming, outgoing):
            side.sort(key=lambda node: (-node["value"], node["id"]))
        # Keep the original hub ID for clients that key links on "income".
        hub = {
            "id": "income", "label": "Cash flow", "kind": "hub",
            "value": max(income_total, spending_total),
        }
        nodes = [*incoming, hub, *outgoing]
        links = [
            {"source": node["id"], "target": hub["id"], "value": node["value"]}
            for node in incoming
        ] + [
            {"source": hub["id"], "target": node["id"], "value": node["value"]}
            for node in outgoing
        ]
    return {
        "days": days,
        "currency": currency,
        "income_total": income_total,
        "spending_total": spending_total,
        "net": net,
        "nodes": nodes,
        "links": links,
    }
