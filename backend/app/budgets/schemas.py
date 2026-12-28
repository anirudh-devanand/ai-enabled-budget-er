import uuid
from datetime import date
from decimal import Decimal
from typing import Annotated, Self

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, model_validator


class BudgetCreateRequest(BaseModel):
    household_id: uuid.UUID
    name: str = Field(default="Monthly budget", min_length=1, max_length=120)
    mode: str = Field(default="flexible", pattern="^(flexible|zero_based)$")
    propose_from_history: bool = False
    currency: str = Field(default="CAD", pattern="^[a-zA-Z]{3}$")


class BudgetResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    household_id: uuid.UUID
    name: str
    mode: str
    currency: str


def _cents(value: Decimal) -> Decimal:
    rounded = value.quantize(Decimal("0.01"))
    if rounded != value:
        raise ValueError("Amounts must be in whole cents")
    return rounded


BudgetAmount = Annotated[
    Decimal,
    Field(ge=0, le=Decimal("999999999999.99"), max_digits=14, decimal_places=2),
    AfterValidator(_cents),
]


class BudgetCategoryTargetRequest(BaseModel):
    category_id: uuid.UUID
    target: BudgetAmount
    rollover: bool = True


class BudgetCategoryStatus(BaseModel):
    category_id: uuid.UUID
    target: Decimal
    actual: Decimal
    remaining: Decimal
    rollover: bool


PlanAmount = Annotated[BudgetAmount, Field(gt=0)]


class BudgetAllocation(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True, extra="forbid")

    category_id: uuid.UUID
    label: str = Field(min_length=1, max_length=60, pattern=r"^[^\x00-\x1f\x7f-\x9f]+$")
    amount: PlanAmount


class BudgetPlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    household_id: uuid.UUID
    currency: str = Field(pattern="^[a-zA-Z]{3}$")
    budget_id: uuid.UUID | None = None
    revision: str | None = Field(default=None, min_length=1, max_length=64)
    planned_amount: PlanAmount
    allocations: list[BudgetAllocation] = Field(min_length=1, max_length=60)

    @model_validator(mode="after")
    def validate_plan(self) -> Self:
        if (self.budget_id is None) != (self.revision is None):
            raise ValueError("An existing budget and its revision must be provided together")
        if len({a.label.casefold() for a in self.allocations}) != len(self.allocations):
            raise ValueError("Give each allocation a distinct label")
        if sum(a.amount for a in self.allocations) > self.planned_amount:
            raise ValueError("Allocations exceed the monthly budget")
        return self


class BudgetDetailResponse(BudgetResponse):
    period_start: date | None = None
    period_end: date | None = None
    categories: list[BudgetCategoryStatus] = Field(default_factory=list)
    revision: str
    planned_amount: Decimal | None = None
    allocations: list[BudgetAllocation] | None = None
