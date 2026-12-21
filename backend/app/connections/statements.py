"""Two-pass statement review. No temporary database rows, file paths or raw document cache."""

import asyncio
import hashlib
import hmac
import json
import uuid
from collections import Counter
from datetime import UTC, datetime
from decimal import Decimal
from typing import Literal

from fastapi import HTTPException, Request
from pydantic import BaseModel
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.security_events import record_security_event
from app.connections import service
from app.connections.models import Account, BankConnection, Transaction
from app.connections.provider import (
    ProviderAccount,
    ProviderError,
    ProviderSnapshot,
    ProviderTransaction,
)
from app.connections.schemas import ConnectionResponse, CsvImportResponse
from app.connections.statement_parser import Entry, Statement, parse_csv
from app.connections.statement_pdf import parse_pdf
from app.connections.statement_upload import Upload
from app.core.config import get_settings
from app.core.security import decrypt_field, encrypt_secret
from app.enrichment.service import enrich_transactions
from app.households.models import Household


class Row(BaseModel):
    id: str
    date: str
    description: str
    amount: str
    currency: str
    duplicate: bool
    already_imported: bool
    source: str


class Totals(BaseModel):
    currency: str
    income: str
    spending: str
    net: str


class Preview(BaseModel):
    format: Literal["csv", "pdf"]
    preview_id: str
    rows: list[Row]
    issues: list[str]
    skipped: int
    reconciliation: Literal["matched", "mismatch", "unavailable"]
    totals: list[Totals]
    can_import: bool


def _digest(*values) -> str:
    payload = json.dumps(values, separators=(",", ":"), default=str).encode()
    return hashlib.sha256(payload).hexdigest()


def _key(when, description, amount, currency):
    return (when.isoformat(), " ".join(description.casefold().split()), f"{amount:.2f}", currency)


def _identity(entry: Entry):
    return _key(entry.date, entry.description, entry.amount, entry.currency)


async def _existing(db: AsyncSession, upload: Upload, rows: list[Entry], account_key: str):
    dates = [row.date for row in rows]
    wanted = {_identity(row) for row in rows}
    existing = set()
    other = set()
    prior = Counter()
    result = await db.stream(
        select(
            Transaction.date,
            Transaction.raw_description,
            Transaction.amount,
            Transaction.currency,
            Transaction.external_id,
            Account.external_id,
            BankConnection.provider,
        )
        .join(Account, Transaction.account_id == Account.id)
        .join(BankConnection, Account.connection_id == BankConnection.id)
        .where(
            BankConnection.household_id == upload.options.household_id,
            Transaction.date.between(min(dates), max(dates)),
        )
        .execution_options(yield_per=500)
    )
    async for when, text, amount, code, external_id, account_id, provider in result:
        key = _key(when, decrypt_field(text) or "", amount, code)
        if key not in wanted:
            continue
        if provider == "csv" and account_id == account_key:
            existing.add(external_id)
        elif provider == "csv":
            prior[key] += 1
        else:
            other.add(key)
    return existing, prior, other


def _review(upload: Upload, statement: Statement, account_key: str, known, user_id: uuid.UUID):
    existing, prior, other = known
    rows = []
    external_ids = {}
    occurrences = Counter()
    totals: dict[str, list[Decimal]] = {}
    for idx, item in enumerate(statement.rows):
        key = _identity(item)
        occurrences[key] += 1
        external_id = _digest(account_key, key, occurrences[key])
        row_id = f"r{idx + 1}"
        external_ids[row_id] = external_id
        saved = external_id in existing or occurrences[key] <= prior[key]
        rows.append(
            Row(
                id=row_id,
                date=item.date.isoformat(),
                description=item.description,
                amount=f"{item.amount:.2f}",
                currency=item.currency,
                source=item.source,
                duplicate=saved or key in other or occurrences[key] > 1,
                already_imported=saved,
            )
        )
        amounts = totals.setdefault(item.currency, [Decimal(0), Decimal(0)])
        amounts[int(item.amount < 0)] += abs(item.amount)
    if any(r.duplicate for r in rows):
        statement.issue("Review repeated entries. Rows already imported cannot be added again.")
    values = [
        Totals(currency=code, income=f"{inc:.2f}", spending=f"{out:.2f}", net=f"{inc - out:.2f}")
        for code, (inc, out) in sorted(totals.items())
    ]
    preview = Preview(
        format=upload.format,
        preview_id="",
        rows=rows,
        issues=statement.issues,
        skipped=statement.skipped,
        reconciliation=statement.reconciliation,
        totals=values,
        can_import=upload.options.purpose == "import"
        and not statement.blocked
        and any(not row.already_imported for row in rows),
    )
    # Bind the response to this principal, household, file, options and exact
    # duplicate state. A different document or intervening import needs review.
    digest = _digest(
        user_id,
        upload.options.model_dump(),
        hashlib.sha256(upload.content).hexdigest(),
        preview.model_dump(),
    )
    preview.preview_id = hmac.digest(
        get_settings().jwt_secret.encode(), digest.encode(), "sha256"
    ).hex()
    return preview, external_ids


_extract_slots = asyncio.Semaphore(2)


async def review(db: AsyncSession, user_id: uuid.UUID, upload: Upload, *, lock: bool = False):
    opts = upload.options
    try:
        async with _extract_slots:
            parser = parse_pdf if upload.format == "pdf" else parse_csv
            statement = await asyncio.to_thread(parser, upload.content, opts)
    except ProviderError as exc:
        raise HTTPException(400, str(exc)) from None
    except (ArithmeticError, ValueError, OverflowError):
        raise HTTPException(400, "Review the statement dates, currencies and amounts.") from None
    if lock:
        # Serialize confirmations for a household, then recompute duplicate state.
        await db.scalar(select(Household.id).where(Household.id == opts.household_id).with_for_update())
    account_key = (
        "statement-"
        + _digest(
            opts.institution_name.casefold(),
            opts.account_name.casefold(),
            opts.account_type,
            opts.currency,
        )[:40]
    )
    known = (
        (set(), Counter(), set())
        if opts.purpose == "assistant"
        else await _existing(db, upload, statement.rows, account_key)
    )
    preview, external_ids = _review(upload, statement, account_key, known, user_id)
    return preview, external_ids, account_key, statement.rows


async def save(db: AsyncSession, user_id: uuid.UUID, request: Request, upload: Upload, *, legacy=False):
    opts = upload.options
    if opts.purpose != "import" or (legacy and upload.format != "csv"):
        raise HTTPException(400, "Use the statement preview and confirm the selected transactions.")
    preview, external_ids, account_key, entries = await review(db, user_id, upload, lock=True)
    if legacy:
        if preview.skipped or any(r.duplicate for r in preview.rows):
            raise HTTPException(409, "Preview the statement to review skipped rows or duplicates.")
        selected = set(external_ids)
    else:
        if not hmac.compare_digest(preview.preview_id, upload.preview_id or ""):
            raise HTTPException(409, "The file, settings or saved entries changed. Preview it again.")
        selected = set(upload.selected_ids or [])
    if (
        not preview.can_import
        or not selected
        or not selected <= {row.id for row in preview.rows if not row.already_imported}
    ):
        raise HTTPException(400, "Select valid unimported rows and resolve statement mismatches first.")

    transactions = [
        ProviderTransaction(
            external_ids[row.id], item.date, item.description, item.amount, item.currency
        )
        for row, item in zip(preview.rows, entries)
        if row.id in selected
    ]
    connection = await db.scalar(
        select(BankConnection)
        .join(Account, Account.connection_id == BankConnection.id)
        .where(
            BankConnection.household_id == opts.household_id,
            BankConnection.provider == "csv",
            Account.external_id == account_key,
        )
    )
    if connection is None:
        connection = BankConnection(
            household_id=opts.household_id,
            provider="csv",
            institution_name=opts.institution_name,
            login_id_encrypted=encrypt_secret(f"csv:{uuid.uuid4()}"),
        )
        db.add(connection)
        await db.flush()
    account = ProviderAccount(
        account_key, opts.account_name, opts.account_type, opts.currency, None, None, transactions
    )
    snapshot = ProviderSnapshot(account_key, opts.institution_name, [account])
    added = await service._apply_snapshot(db, connection, snapshot)
    if len(added) != len(selected):
        raise HTTPException(409, "Some rows are now saved. Preview the file again.")
    await enrich_transactions(db, connection.household_id, added, allow_descriptor_index=False)
    connection.status = "active"
    connection.last_synced_at = datetime.now(UTC)
    await record_security_event(
        db,
        event_type=f"{upload.format}_import",
        user_id=user_id,
        request=request,
        meta={"connection_id": str(connection.id), "imported": len(added)},
    )
    await db.commit()
    await db.refresh(connection)
    return CsvImportResponse(
        connection=ConnectionResponse.model_validate(connection), imported_transactions=len(added)
    )
