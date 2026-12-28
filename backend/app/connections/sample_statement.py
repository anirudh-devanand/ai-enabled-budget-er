"""A bank-free import path. Clients submit selections, never statement contents."""

import uuid
from datetime import date, timedelta
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

from app.connections.statement_upload import Options, Upload


class SampleRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    household_id: uuid.UUID
    purpose: Literal["import", "assistant"] = "import"


class ConfirmSample(SampleRequest):
    purpose: Literal["import"] = "import"
    preview_id: str = Field(pattern="^[a-f0-9]{64}$")
    selected_ids: list[str] = Field(min_length=1, max_length=10)


def sample_statement(body: SampleRequest) -> Upload:
    # Fixed within the month to make re-imports idempotent. Always in the past.
    start = date.today().replace(day=1) - timedelta(days=15)
    rows = [
        ("DIRECT DEPOSIT PAYROLL", "2180.50"), ("FARM BOY", "-64.21"),
        ("PRESTO", "-20.00"), ("UBER EATS", "-27.80"), ("AMAZON.CA", "-44.36"),
        ("MAPLE RESTAURANT", "-52.31"), ("UBER TRIP", "-14.25"),
        ("ROGERS COMMUNICATIONS", "-65.00"), ("UBER EATS", "-19.20"),
        ("INDIGO BOOKS", "-18.77"),
    ]
    text = "date,description,amount\n" + "".join(
        f"{start + timedelta(days=i)},{merchant},{amount}\n"
        for i, (merchant, amount) in enumerate(rows)
    )
    return Upload(
        Options(household_id=body.household_id, purpose=body.purpose,
                institution_name="Woney sample", account_name="Sample chequing", currency="CAD"),
        text.encode(), "csv",
        body.preview_id if isinstance(body, ConfirmSample) else None,
        body.selected_ids if isinstance(body, ConfirmSample) else None,
    )
