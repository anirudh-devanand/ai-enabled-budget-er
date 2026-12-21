"""Synthetic documents only. No fixtures on disk and no provider accounts."""

import io
import json
import uuid
from contextlib import aclosing
from decimal import Decimal

import pytest
from pypdf import PdfWriter
from pypdf.generic import DecodedStreamObject, DictionaryObject, NameObject
from sqlalchemy import select

from app.connections.models import Transaction
from app.connections.provider import ProviderError
from app.connections.statement_parser import parse_csv
from app.connections.statement_pdf import parse_pdf
from app.connections.statement_upload import Options
from app.core.database import get_db
from app.core.security import decrypt_field
from app.enrichment.models import DescriptorEmbedding
from app.main import app
from tests.conftest import register_and_login

BASE = "/v1/connections/import"


def options(**kwargs):
    return Options(household_id=uuid.uuid4(), **kwargs)


def pdf(*lines, protected=False):
    writer = PdfWriter()
    page = writer.add_blank_page(width=660, height=720)
    if lines:
        name = NameObject
        font = DictionaryObject(
            {
                name("/Type"): name("/Font"),
                name("/Subtype"): name("/Type1"),
                name("/BaseFont"): name("/Courier"),
            }
        )
        page[name("/Resources")] = DictionaryObject(
            {name("/Font"): DictionaryObject({name("/F1"): font})}
        )
        data = DecodedStreamObject()
        commands = [f"BT /F1 10 Tf 24 {700 - n * 14} Td ({line}) Tj ET" for n, line in enumerate(lines)]
        data.set_data("\n".join(commands).encode())
        page[name("/Contents")] = writer._add_object(data)
    if protected:
        writer.encrypt(uuid.uuid4().hex)
    output = io.BytesIO()
    writer.write(output)
    return output.getvalue()


def test_csv_formats_signs_periods_and_currencies():
    raw = (
        "Preamble,RBC\nTransaction Date,Description 1,Description 2,CAD$,USD$\n"
        '23/02/2025,Shop,Test,(9.00),\n02/03/2025,Payroll,,,"1,203.01"\n'
    )
    parsed = parse_csv(raw.encode(), options())
    assert [(row.description, row.currency, row.amount) for row in parsed.rows] == [
        ("Shop Test", "CAD", Decimal(-9)),
        ("Payroll", "USD", Decimal("1203.01")),
    ]
    assert parsed.rows[1].date.isoformat() == "2025-03-02"
    raw = "Date;Libellé;Retrait;Dépôt\n2025-02-03;Café;7,50;\n2025-02-04;Revenu;;111,50"
    assert [r.amount for r in parse_csv(raw.encode("utf-16"), options()).rows] == [
        Decimal("-7.50"),
        Decimal("111.50"),
    ]
    raw = b"Date,Merchant,Amount\n02/03/2025,Shop,100\n"
    with pytest.raises(ProviderError, match="ambiguous"):
        parse_csv(raw, options())
    assert parse_csv(raw, options(date_order="mdy", account_type="credit")).blocked
    row = parse_csv(raw, options(date_order="dmy", account_type="credit", sign_mode="invert")).rows[0]
    assert row.date.isoformat() == "2025-03-02" and row.amount == -100


def test_conflicts_and_malformed_rows_are_excluded():
    rows = b"""Date,Description,Debit,Credit,Currency
2025-01-01,Card,40.50,,CAD
2025-01-02,Conflict,2,5,CAD
2025-01-03,Invalid,12.345,,CAD
2025-01-04,Bad currency,2,,XYZ
2025-01-05,Mismatch,USD 7.99,,CAD
2025-01-06,Non-finite,NaN,,CAD
2025-01-07,Zero,0,,CAD
2025-02-30,Date,5,,CAD
"""
    parsed = parse_csv(rows, options())
    assert len(parsed.rows) == 1 and parsed.skipped == 7
    assert parsed.rows[0].amount == Decimal("-40.50")
    assert not any("Mismatch" in issue for issue in parsed.issues)


def test_pdf_text_table_and_reconciliation():
    data = pdf(
        "Checking statement",
        "Opening Balance 100.00",
        "Date Description Amount Balance",
        "2025-02-05 Cafe -3.45 96.55",
        "2025-02-06 Payroll 50.00 146.55",
        "Closing Balance 146.55",
    )
    result = parse_pdf(data, options())
    assert result.reconciliation == "matched" and len(result.rows) == 2
    assert result.rows[0].amount == Decimal("-3.45")
    assert result.rows[1].description == "Payroll"
    raw = b"Date,Description,Debit,Credit,Balance\n2025-01-01,Cafe,5,,95\n2025-01-02,Bonus,,6,103"
    mismatch = parse_csv(raw, options())
    assert mismatch.reconciliation == "mismatch" and mismatch.blocked
    data = pdf(
        "Date           Description          Debit      Credit    Balance",
        "2025-02-05     Cafe                  3.45                 96.55",
        "2025-02-06     Payroll                         50.00     146.55",
    )
    result = parse_pdf(data, options())
    assert result.reconciliation == "matched"
    assert [r.amount for r in result.rows] == [Decimal("-3.45"), Decimal(50)]


@pytest.mark.parametrize(
    "data,reason",
    [
        (pdf(), "scanned"),
        (pdf(protected=True), "protected"),
        (b"%PDF-broken", "Unable"),
    ],
)
def test_pdf_errors(data, reason):
    with pytest.raises(ProviderError, match=reason):
        parse_pdf(data, options())


@pytest.fixture
async def session(client, register_payload):
    tokens = await register_and_login(client, register_payload)
    headers = {"Authorization": f"Bearer {tokens['access_token']}"}
    household = (await client.get("/v1/households/", headers=headers)).json()[0]["id"]
    return headers, {"household_id": household, "account_name": "Example"}


async def test_review_selection_and_retry(client, session):
    headers, fields = session
    data = "Date,Description,Amount\n2025-04-01,Shop,-4.99\n2025-04-01,Shop,-4.99\n2025-04-02,Income,8"
    files = {"file": ("sample.csv", data)}

    async def preview():
        return await client.post(BASE + "/preview", headers=headers, data=fields, files=files)

    first = await preview()
    assert first.status_code == 200 and "no-store" in first.headers["cache-control"]
    batch = first.json()
    assert batch["skipped"] == 0 and batch["can_import"]
    assert batch["totals"] == [
        {"currency": "CAD", "income": "8.00", "spending": "9.98", "net": "-1.98"}
    ]
    assert [r["duplicate"] for r in batch["rows"]] == [False, True, False]
    chosen = [batch["rows"][0]["id"]]
    body = {**fields, "preview_id": batch["preview_id"], "selected_ids": json.dumps(chosen)}

    async def confirm(payload):
        return await client.post(BASE + "/confirm", headers=headers, data=payload, files=files)

    assert (await confirm({**body, "currency": "USD"})).status_code == 409
    assert (await confirm({**body, "selected_ids": '["not-in-file"]'})).status_code == 400
    result = await confirm(body)
    assert result.status_code == 201 and result.json()["imported_transactions"] == 1
    assert (await confirm(body)).status_code == 409
    again = (await preview()).json()
    assert [r["already_imported"] for r in again["rows"]] == [True, False, False]
    async with aclosing(app.dependency_overrides[get_db]()) as sessions:
        db = await anext(sessions)
        transaction = (await db.scalars(select(Transaction))).one()
        assert (
            transaction.raw_description != "Shop"
            and decrypt_field(transaction.raw_description) == "Shop"
        )
        assert not (await db.scalars(select(DescriptorEmbedding))).all()


async def test_readonly_pdf_and_no_spooling(client, session, monkeypatch):
    headers, fields = session
    fields = {**fields, "purpose": "assistant"}
    data = pdf("Date Description Amount", "2025-02-05 ABC -3.45")
    files = {"file": ("sample.pdf", data)}
    result = await client.post(BASE + "/preview", headers=headers, data=fields, files=files)
    assert result.status_code == 200 and not result.json()["can_import"]
    selection = {"selected_ids": '["r1"]', "preview_id": result.json()["preview_id"]}
    confirm = await client.post(
        BASE + "/confirm", headers=headers, data={**fields, **selection}, files=files
    )
    assert confirm.status_code == 400

    def fail_rollover(*args, **kwargs):
        pytest.fail("A file reached disk")

    monkeypatch.setattr("tempfile.SpooledTemporaryFile.rollover", fail_rollover)
    large = {"file": ("test.csv", b"\n" * 1_200_000 + b"Date,Description,Amount\n2025-02-05,Test,1.00")}
    response = await client.post(BASE + "/preview", headers=headers, data=fields, files=large)
    assert response.status_code == 400
    oversized = {"file": ("test.csv", b"X" * 5_200_000)}
    result = await client.post(BASE + "/preview", headers=headers, data=fields, files=oversized)
    assert result.status_code == 413
    result = await client.get(
        "/v1/connections/", headers=headers, params={"household_id": fields["household_id"]}
    )
    assert result.json() == []


async def test_brokerage_activity_is_not_spending(client, session):
    headers, fields = session
    fields["account_type"] = "investment"
    from datetime import date

    raw = "trade_date,action,symbol,description,quantity,price,net_amount,currency\n"
    raw += f"{date.today()},Buy,XYZ,Example,2,40,-80,CAD\n"
    files = {"file": ("broker.csv", raw)}
    preview = (await client.post(BASE + "/preview", headers=headers, data=fields, files=files)).json()
    assert preview["rows"][0]["amount"] == "-80.00"
    fields.update(preview_id=preview["preview_id"], selected_ids='["r1"]')
    assert (
        await client.post(BASE + "/confirm", headers=headers, data=fields, files=files)
    ).status_code == 201
    summary = await client.get(
        "/v1/metrics/period-summary", headers=headers, params={"household_id": fields["household_id"]}
    )
    assert Decimal(summary.json()["spending_total"]) == 0
