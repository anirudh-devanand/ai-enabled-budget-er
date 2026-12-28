import uuid
from datetime import date
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.ext.asyncio import AsyncSession

from app.budgets import service
from app.budgets.schemas import (
    BudgetCategoryStatus,
    BudgetCategoryTargetRequest,
    BudgetCreateRequest,
    BudgetDetailResponse,
    BudgetPlanRequest,
    BudgetResponse,
)
from app.connections.service import user_in_household
from app.core.database import get_db
from app.core.deps import get_current_user
from app.enrichment.service import category_for_household
from app.users.models import User

router = APIRouter(prefix="/v1/budgets", tags=["budgets"])
DbDep = Annotated[AsyncSession, Depends(get_db)]
CurrentUser = Annotated[User, Depends(get_current_user)]


@router.post("/", response_model=BudgetResponse, status_code=status.HTTP_201_CREATED)
async def create_budget(body: BudgetCreateRequest, user: CurrentUser, db: DbDep):
    if not await user_in_household(db, user.id, body.household_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Household not found")
    if body.propose_from_history:
        return await service.propose_budget_from_history(db, body.household_id, body.name, body.currency.upper())
    return await service.create_budget(db, body.household_id, body.name, body.mode, body.currency.upper())


@router.get("/", response_model=list[BudgetResponse])
async def list_budgets(household_id: uuid.UUID, user: CurrentUser, db: DbDep):
    if not await user_in_household(db, user.id, household_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Household not found")
    return await service.list_budgets(db, household_id)


@router.post("/plan", response_model=BudgetDetailResponse)
async def save_budget_plan(body: BudgetPlanRequest, user: CurrentUser, db: DbDep):
    budget = None
    if body.budget_id is not None:
        budget = await service.get_budget_for_user(db, body.budget_id, user.id, write=True)
        if budget is None or budget.household_id != body.household_id:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Budget not found")
    elif not await user_in_household(db, user.id, body.household_id):
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Household not found")
    saved = await service.save_plan(db, budget, body)
    detail = await service.budget_detail(db, saved)
    await db.commit()
    return detail


@router.get("/{budget_id}", response_model=BudgetDetailResponse)
async def get_budget(budget_id: uuid.UUID, user: CurrentUser, db: DbDep):
    budget = await service.get_budget_for_user(db, budget_id, user.id)
    if budget is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Budget not found")
    return await service.budget_detail(db, budget)


@router.put("/{budget_id}/categories", response_model=BudgetCategoryStatus)
async def set_target(
    budget_id: uuid.UUID, body: BudgetCategoryTargetRequest, user: CurrentUser, db: DbDep
):
    budget = await service.get_budget_for_user(db, budget_id, user.id, write=True)
    if budget is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Budget not found")
    category = await category_for_household(db, budget.household_id, body.category_id)
    if category is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "Unknown category")
    await service.set_category_target(db, budget, category, body.target, body.rollover)
    statuses = await service.budget_status(db, budget)
    match = next(s for s in statuses if s["category_id"] == body.category_id)
    detail = BudgetCategoryStatus(**match)
    await db.commit()
    return detail
