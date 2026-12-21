"""Regression tests for the category-only cash-flow graph."""

import uuid
from contextlib import aclosing
from datetime import date, timedelta
from decimal import Decimal

import pytest

from app.connections.models import Account, BankConnection, Transaction
from app.core.database import get_db
from app.enrichment.models import Category, Merchant, TransactionEnrichment
from app.enrichment.service import ensure_default_categories
from app.households.models import Household
from app.main import app
from tests.conftest import register_and_login


def assert_conserved(graph):
    nodes = {node["id"]: node for node in graph["nodes"]}
    assert len(nodes) == len(graph["nodes"])
    assert len(graph["links"]) == len(nodes) - 1
    assert nodes["income"]["kind"] == "hub"
    total = Decimal(str(nodes["income"]["value"]))
    assert total == Decimal(str(max(graph["income_total"], graph["spending_total"])))
    incoming = Decimal(0)
    outgoing = Decimal(0)
    connected = set()
    for edge in graph["links"]:
        amount = Decimal(str(edge["value"]))
        assert amount > 0
        if edge["target"] == "income":
            node = nodes[edge["source"]]
            assert node["kind"] in {"income", "deficit"}
            incoming += amount
        else:
            assert edge["source"] == "income"
            node = nodes[edge["target"]]
            assert node["kind"] in {"spending", "surplus"}
            outgoing += amount
        assert node["value"] == edge["value"]
        connected.add(node["id"])
    assert connected == nodes.keys() - {"income"}
    assert incoming == outgoing == total


@pytest.fixture
async def ledger(client, register_payload):
    login = await register_and_login(client, register_payload)
    headers = {"Authorization": f"Bearer {login['access_token']}"}
    response = await client.get("/v1/households/", headers=headers)
    household_id = uuid.UUID(response.json()[0]["id"])
    async with aclosing(app.dependency_overrides[get_db]()) as sessions:
        db = await anext(sessions)
        other = Household(name="Private household")
        merchant = Merchant(name="Private merchant")
        db.add_all([other, merchant])
        categories = await ensure_default_categories(db)
        categories["private"] = Category(slug="private", name="Private category")
        db.add(categories["private"])
        await db.flush()

        def account(provider, owner=household_id):
            bank = BankConnection(
                id=uuid.uuid4(), household_id=owner, provider=provider, login_id_encrypted="fixture"
            )
            acct = Account(
                id=uuid.uuid4(), connection_id=bank.id, external_id="fixture",
                name="Private account", type="checking",
            )
            db.add_all([bank, acct])
            return acct.id

        cash = account("plaid")
        statement = account("csv")

        def add(amount, category=None, *, age=0, currency="CAD", account_id=cash):
            txn = Transaction(
                id=uuid.uuid4(), external_id=uuid.uuid4().hex, account_id=account_id,
                date=date.today() - timedelta(days=age), raw_description="Private description",
                amount=Decimal(amount), currency=currency,
            )
            db.add(txn)
            if category is not None:
                db.add(TransactionEnrichment(
                    transaction_id=txn.id, merchant_id=merchant.id,
                    category_id=categories[category].id if category else None,
                ))

        add("100.09", "income", age=6)
        add("1.01", "transfers")
        add("0.02", "")  # unresolved
        add("-15.00", "groceries")
        add("-0.10", "groceries", account_id=statement)
        add("-3.03", "transfers")
        add("-2.11")  # no enrichment yet
        add("-1.01", "private")
        add("-900", age=7)
        add("900", age=-1)
        add("900", account_id=account("snaptrade"))
        add("-900", account_id=account("plaid", other.id))
        add("2.05", currency="USD")
        add("-7.10", "dining", currency="USD")
        add("-2.01", currency="EUR")
        add("3.45", currency="GBP")
        add("1.10", currency="JPY")
        add("-1.10", currency="JPY")
        add("0", currency="AUD")
        categories["pets"] = Category(
            household_id=household_id, slug="private-slug", name="Pet care",
        )
        categories["other"] = Category(
            household_id=other.id, slug="private-foreign", name="Private foreign category",
        )
        db.add_all([categories["pets"], categories["other"]])
        await db.flush()
        add("3.50", "pets", currency="NZD")
        add("-12.80", "pets", currency="NZD")
        add("-1.20", "pets", currency="NZD")
        # Simulate an invalid cross-household reference without losing the cash amount.
        add("-2.60", "other", currency="NZD")
        add("-0.40", currency="NZD")
        await db.commit()
    return headers, str(household_id), str(other.id)


async def test_sankey_cash_scope_categories_and_privacy(client, ledger):
    headers, household_id, other = ledger
    params = {"household_id": household_id, "currency": "cad", "days": 7}
    result = await client.get("/v1/metrics/sankey", headers=headers, params=params)
    assert result.status_code == 200
    assert "private" not in result.text.lower() and household_id not in result.text
    graph = result.json()
    assert graph["days"] == 7 and graph["currency"] == "CAD"
    assert (graph["income_total"], graph["spending_total"], graph["net"]) == (101.12, 21.25, 79.87)
    assert [(n["kind"], n["label"], n["value"]) for n in graph["nodes"]] == [
        ("income", "Income", 100.09),
        ("income", "Transfers", 1.01),
        ("income", "Uncategorized", 0.02),
        ("hub", "Cash flow", 101.12),
        ("surplus", "Surplus", 79.87),
        ("spending", "Groceries", 15.10),
        ("spending", "Uncategorized", 3.12),
        ("spending", "Transfers", 3.03),
    ]
    assert_conserved(graph)
    params["household_id"] = other
    denied = await client.get("/v1/metrics/sankey", headers=headers, params=params)
    assert denied.status_code == 404


async def test_sankey_reconciles_to_period_summary(client, ledger):
    headers, household_id, _ = ledger
    for currency, net, balancing in [
        ("USD", -5.05, "deficit"), ("EUR", -2.01, "deficit"),
        ("GBP", 3.45, "surplus"), ("JPY", 0, None),
        ("AUD", 0, None), ("CHF", 0, None),
    ]:
        params = {"household_id": household_id, "currency": currency}
        result = await client.get("/v1/metrics/sankey", headers=headers, params=params)
        summary = await client.get("/v1/metrics/period-summary", headers=headers, params=params)
        assert result.status_code == summary.status_code == 200
        graph = result.json()
        assert graph["currency"] == currency and graph["days"] == 30
        for field in ("income_total", "spending_total", "net"):
            assert Decimal(str(graph[field])) == Decimal(summary.json()[field])
        assert graph["net"] == net
        adjustments = [(n["kind"], n["value"]) for n in graph["nodes"]
                       if n["kind"] in {"deficit", "surplus"}]
        assert adjustments == ([(balancing, abs(net))] if balancing else [])
        if currency in {"CHF", "AUD"}:
            assert graph["nodes"] == graph["links"] == []
        else:
            assert_conserved(graph)

async def test_sankey_custom_category_names_are_household_scoped(client, ledger):
    headers, hid, other = ledger
    params = {"household_id": hid, "currency": "NZD"}
    result = await client.get("/v1/metrics/sankey", headers=headers, params=params)
    assert result.status_code == 200
    assert "private" not in result.text.lower() and hid not in result.text and other not in result.text
    graph = result.json()
    assert [(node["kind"], node["label"], node["value"]) for node in graph["nodes"]] == [
        ("deficit", "Deficit", 13.50), ("income", "Pet care", 3.50),
        ("hub", "Cash flow", 17), ("spending", "Pet care", 14),
        ("spending", "Uncategorized", 3),
    ]
    assert_conserved(graph)
