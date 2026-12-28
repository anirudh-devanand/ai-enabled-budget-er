import calendar
import uuid
from datetime import date, timedelta
from decimal import Decimal

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.budgets.models import Budget, BudgetCategory, BudgetPeriod
from app.budgets.schemas import BudgetDetailResponse, BudgetPlanRequest
from app.connections.models import Account, BankConnection, Transaction
from app.connections.reporting import cash_scope
from app.enrichment.models import Category, TransactionEnrichment
from app.enrichment.service import ensure_default_categories
from app.households.models import HouseholdMember


def month_bounds(ref: date | None = None) -> tuple[date, date]:
    ref = ref or date.today()
    start = ref.replace(day=1)
    last = calendar.monthrange(ref.year, ref.month)[1]
    end = ref.replace(day=last)
    return start, end


async def create_budget(
    db: AsyncSession, household_id: uuid.UUID, name: str, mode: str, currency: str = "CAD"
) -> Budget:
    budget = Budget(household_id=household_id, name=name, currency=currency, mode=mode)
    db.add(budget)
    await db.flush()
    start, end = month_bounds()
    period = BudgetPeriod(budget_id=budget.id, start_date=start, end_date=end)
    db.add(period)
    await db.commit()
    await db.refresh(budget)
    return budget


async def propose_budget_from_history(
    db: AsyncSession, household_id: uuid.UUID, name: str = "Suggested budget", currency: str = "CAD"
) -> Budget:
    """Create a flexible budget with category targets from last 90 days of spend."""
    await ensure_default_categories(db)
    start_hist = date.today() - timedelta(days=89)
    result = await db.execute(
        select(
            TransactionEnrichment.category_id,
            func.sum(Transaction.amount),
        )
        .join(Transaction, Transaction.id == TransactionEnrichment.transaction_id)
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(
            cash_scope(household_id, currency, start_hist),
            TransactionEnrichment.category_id.is_not(None),
            Transaction.amount < 0,
        )
        .group_by(TransactionEnrichment.category_id)
    )
    spends = {cat_id: abs(total or Decimal("0")) for cat_id, total in result.all()}

    budget = Budget(household_id=household_id, name=name, currency=currency, mode="flexible")
    db.add(budget)
    await db.flush()
    start, end = month_bounds()
    period = BudgetPeriod(budget_id=budget.id, start_date=start, end_date=end)
    db.add(period)
    await db.flush()

    # Average monthly = total / 3 as a rough proposal.
    for category_id, total in spends.items():
        monthly = (total / Decimal("3")).quantize(Decimal("0.01"))
        if monthly <= 0:
            continue
        db.add(
            BudgetCategory(
                period_id=period.id,
                category_id=category_id,
                target=monthly,
                rollover=True,
            )
        )
    await db.commit()
    await db.refresh(budget)
    return budget


def _revision(budget: Budget, period: BudgetPeriod | None) -> str:
    if period is None:
        # An empty month must not accept a draft opened in a previous month.
        return f"{budget.id}/{month_bounds()[0]}"
    return str(period.revision or period.id)


async def save_plan(
    db: AsyncSession, budget: Budget | None, plan: BudgetPlanRequest
) -> Budget:
    """Replace this month's targets within the caller's locked transaction."""
    if budget is not None and budget.currency != plan.currency.upper():
        raise HTTPException(400, "Budget currency does not match")

    totals: dict[uuid.UUID, Decimal] = {}
    for item in plan.allocations:
        totals[item.category_id] = totals.get(item.category_id, Decimal(0)) + item.amount
    allowed = await db.scalars(
        select(Category.id).where(
            Category.id.in_(totals.keys()),
            Category.household_id.is_(None) | (Category.household_id == plan.household_id),
        )
    )
    if set(allowed) != totals.keys():
        raise HTTPException(400, "Unknown category")

    if budget is None:
        budget = Budget(household_id=plan.household_id, currency=plan.currency.upper())
        db.add(budget)
        await db.flush()
        period = None
    else:
        period = await _current_period(db, budget.id)
        if plan.revision != _revision(budget, period):
            raise HTTPException(409, "The budget changed. Refresh before editing again.")

    if period is None:
        start, end = month_bounds()
        period = BudgetPeriod(budget_id=budget.id, start_date=start, end_date=end)
        db.add(period)
        await db.flush()

    period.revision = uuid.uuid4()
    period.planned_amount = plan.planned_amount
    # Store decimal strings, never floats. Branch order is part of the diagram.
    period.allocations = [item.model_dump(mode="json") for item in plan.allocations]
    existing = await db.scalars(
        select(BudgetCategory).where(BudgetCategory.period_id == period.id)
    )
    for row in existing:
        if row.category_id in totals:
            row.target = totals.pop(row.category_id)
        else:
            await db.delete(row)
    for category_id, amount in totals.items():
        db.add(BudgetCategory(period_id=period.id, category_id=category_id, target=amount))
    await db.flush()
    return budget


def _adjust_plan(
    budget: Budget, period: BudgetPeriod, category: Category, target: Decimal
) -> None:
    """Keep the regular target editor in sync without discarding named splits."""
    if period.allocations is None:
        return
    items = list(period.allocations)
    matches = [i for i, item in enumerate(items) if item["category_id"] == str(category.id)]
    if len(matches) > 1:
        if target != sum(Decimal(items[i]["amount"]) for i in matches):
            raise HTTPException(409, "Edit split targets in the budget builder.")
        return
    if matches:
        i = matches[0]
        items[i] = {**items[i], "amount": str(target)}
    else:
        items.append({"category_id": str(category.id), "label": category.name, "amount": str(target)})
    try:
        plan = BudgetPlanRequest(
            household_id=budget.household_id,
            currency=budget.currency,
            planned_amount=max(period.planned_amount, sum(Decimal(i["amount"]) for i in items)),
            allocations=items,
        )
    except ValidationError:
        raise HTTPException(409, "Edit this target in the budget builder.") from None
    period.planned_amount = plan.planned_amount
    period.allocations = [item.model_dump(mode="json") for item in plan.allocations]


async def set_category_target(
    db: AsyncSession,
    budget: Budget,
    category: Category,
    target: Decimal,
    rollover: bool = True,
) -> None:
    period = await _current_period(db, budget.id)
    if period is None:
        start, end = month_bounds()
        period = BudgetPeriod(budget_id=budget.id, start_date=start, end_date=end)
        db.add(period)
        await db.flush()
    _adjust_plan(budget, period, category, target)
    period.revision = uuid.uuid4()
    existing = (
        await db.execute(
            select(BudgetCategory).where(
                BudgetCategory.period_id == period.id,
                BudgetCategory.category_id == category.id,
            )
        )
    ).scalar_one_or_none()
    if existing is None:
        existing = BudgetCategory(
            period_id=period.id, category_id=category.id, target=target, rollover=rollover
        )
        db.add(existing)
    else:
        existing.target = target
        existing.rollover = rollover
    await db.flush()


async def _current_period(db: AsyncSession, budget_id: uuid.UUID) -> BudgetPeriod | None:
    today = date.today()
    result = await db.execute(
        select(BudgetPeriod).where(
            BudgetPeriod.budget_id == budget_id,
            BudgetPeriod.start_date <= today,
            BudgetPeriod.end_date >= today,
        )
    )
    return result.scalar_one_or_none()


async def list_budgets(db: AsyncSession, household_id: uuid.UUID) -> list[Budget]:
    result = await db.execute(
        select(Budget).where(Budget.household_id == household_id).order_by(Budget.created_at)
    )
    return list(result.scalars().all())


async def get_budget_for_user(
    db: AsyncSession, budget_id: uuid.UUID, user_id: uuid.UUID, *, write: bool = False
) -> Budget | None:
    # Serialize both editors on the parent even before a new month has a row.
    # A shared lock lets readers fetch consistent branches, revision and targets.
    return await db.scalar(
        select(Budget)
        .join(HouseholdMember, HouseholdMember.household_id == Budget.household_id)
        .where(Budget.id == budget_id, HouseholdMember.user_id == user_id)
        .with_for_update(of=Budget, read=not write)
    )


async def budget_detail(db: AsyncSession, budget: Budget) -> BudgetDetailResponse:
    period = await _current_period(db, budget.id)
    return BudgetDetailResponse(
        id=budget.id,
        household_id=budget.household_id,
        name=budget.name,
        mode=budget.mode,
        currency=budget.currency,
        period_start=period.start_date if period else None,
        period_end=period.end_date if period else None,
        revision=_revision(budget, period),
        planned_amount=period.planned_amount if period else None,
        allocations=period.allocations if period else None,
        categories=await budget_status(db, budget, period) if period else [],
    )


async def budget_status(
    db: AsyncSession, budget: Budget, period: BudgetPeriod | None = None
) -> list[dict]:
    """Per-category target vs actual for the current period."""
    period = period or await _current_period(db, budget.id)
    if period is None:
        return []
    cats = (
        await db.execute(
            select(BudgetCategory).where(BudgetCategory.period_id == period.id)
        )
    ).scalars().all()
    if not cats:
        return []
    spending = await db.execute(
        select(TransactionEnrichment.category_id, func.sum(Transaction.amount))
        .join(Transaction, Transaction.id == TransactionEnrichment.transaction_id)
        .join(Account, Account.id == Transaction.account_id)
        .join(BankConnection, BankConnection.id == Account.connection_id)
        .where(
            cash_scope(budget.household_id, budget.currency, period.start_date),
            TransactionEnrichment.category_id.in_([bc.category_id for bc in cats]),
            Transaction.date <= period.end_date,
            Transaction.amount < 0,
        )
        .group_by(TransactionEnrichment.category_id)
    )
    spent = dict(spending.all())
    rows = []
    for bc in cats:
        actual = abs(spent.get(bc.category_id, Decimal(0)))
        rows.append(
            {
                "category_id": bc.category_id,
                "target": bc.target,
                "actual": actual,
                "remaining": bc.target - actual,
                "rollover": bc.rollover,
            }
        )
    return rows
