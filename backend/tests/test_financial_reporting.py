"""Exercise real adapters and HTTP routes with synthetic SDK/bank responses."""
import json
from datetime import date, timedelta
from decimal import Decimal
from types import SimpleNamespace
from unittest.mock import Mock
from urllib.parse import parse_qs, urlsplit

import pytest

from app.connections import snaptrade
from app.connections.csv_import import parse_bank_csv
from app.connections.plaid import PlaidProvider, _parse_plaid_snapshot
from app.connections.provider import ProviderAccount, ProviderError, ProviderSnapshot, ProviderTransaction
from app.connections.router import get_provider
from app.core.config import get_settings
from app.main import app
from tests.conftest import register_and_login
from tests.test_connections import FakeProvider


@pytest.fixture
async def household(client, register_payload):
    login = await register_and_login(client, register_payload)
    headers = {"Authorization": f"Bearer {login['access_token']}"}
    result = await client.get("/v1/households/", headers=headers)
    return headers, result.json()[0]["id"]


@pytest.fixture
def brokerage(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "snaptrade_client_id", "fixture")
    monkeypatch.setattr(settings, "snaptrade_consumer_key", "fixture")
    sdk = Mock()
    monkeypatch.setattr(snaptrade, "_client", lambda: sdk)
    sdk.authentication.register_snap_trade_user.return_value = {"userSecret": "fixture"}
    sdk.authentication.login_snap_trade_user.return_value = {
        "redirectURI": "https://example.test/portal"
    }
    sdk.connections.list_brokerage_authorizations.return_value = [
        {"id": "test-broker", "brokerage": {"name": "Example"}}
    ]
    info = sdk.account_information
    del info.get_all_account_positions  # Legacy SDK shape. Test the unified API separately.
    info.list_user_accounts.return_value = SimpleNamespace(
        body=[
            {
                "id": "investment-1",
                "name": "Investment account",
                "brokerage_authorization": "test-broker",
                "balance": {"total": {"amount": 1500, "currency": "USD"}},
            },
            {"id": "another", "brokerage_authorization": "other"},
            {"id": "unlinked"},
        ]
    )
    info.get_user_account_balance.return_value = [{"currency": {"code": "USD"}, "cash": 100}]
    info.get_user_account_positions.return_value = [
        {
            "symbol": {"symbol": {"raw_symbol": "ABC", "currency": {"code": "USD"}}},
            "units": 14,
            "price": 100,
        }
    ]
    info.get_account_activities.return_value = {
        "data": [
            {
                "id": "buy-1", "trade_date": date.today().isoformat(),
                "type": "BUY", "amount": -1400, "currency": {"code": "USD"},
            }
        ]
    }
    return sdk


async def _snapshot(brokerage):
    result = await snaptrade.SnapTradeProvider().fetch_snapshot("snaptrade:test-broker:demo:fixture")
    assert [a.external_id for a in result.accounts] == ["investment-1"]
    return result.accounts[0]


@pytest.mark.parametrize("amount", [1500, 0, -100])
async def test_brokerage_total_is_authoritative_even_when_zero(brokerage, amount):
    info = brokerage.account_information
    info.list_user_accounts.return_value.body[0]["balance"]["total"]["amount"] = amount
    account = await _snapshot(brokerage)
    assert (account.balance, account.currency) == (amount, "USD")
    assert account.holdings[0].currency == "USD"
    assert account.holdings[0].market_value == 1400
    info.get_user_account_balance.assert_not_called()


async def test_brokerage_fallback_requires_complete_single_currency_snapshot(brokerage):
    info = brokerage.account_information
    info.list_user_accounts.return_value.body[0]["balance"]["total"] = None
    account = await _snapshot(brokerage)
    assert (account.balance, account.currency) == (1500, "USD")
    pos = info.get_user_account_positions.return_value[0]
    pos["cash_equivalent"] = True
    assert (await _snapshot(brokerage)).balance == 100
    pos["cash_equivalent"] = False
    pos["price"] = 0
    assert (await _snapshot(brokerage)).balance == 100
    pos["price"] = None
    pos["average_purchase_price"] = 10
    account = await _snapshot(brokerage)
    assert account.balance is None
    assert account.holdings[0].market_value is None
    pos["price"] = 100
    info.get_user_account_balance.return_value.append({"currency": "CAD", "cash": 1})
    assert (await _snapshot(brokerage)).balance is None


async def test_unified_positions_use_units_multiplier_and_real_freshness(brokerage):
    info = brokerage.account_information
    info.get_all_account_positions = Mock(return_value={
        "results": [
            {
                "instrument": {"kind": "stock", "id": "s", "symbol": "ABC", "currency": "CAD"},
                "units": "10.5", "price": "2", "currency": "CAD",
            },
            {
                "instrument": {"kind": "option", "id": "o", "symbol": "ABC1", "multiplier": "100"},
                "units": "-3", "price": "0.25", "currency": "USD",
            },
        ],
        "data_freshness": {"as_of": "2026-11-12T10:00:00Z"},
    })
    account = await _snapshot(brokerage)
    assert account.balance == 1500 and account.currency == "USD"
    stock, option = account.holdings
    assert stock.market_value == 21 and stock.currency == "CAD"
    assert option.market_value == -75 and option.currency == "USD"
    assert option.as_of.isoformat() == "2026-11-12T10:00:00+00:00"
    info.get_user_account_positions.assert_not_called()


async def test_installed_brokerage_sdk_serializes_queries_and_reads_all_pages(monkeypatch):
    """Use the pinned SDK with its network transport replaced."""
    from snaptrade_client.api_client import ApiClient
    from snaptrade_client.rest import ResponseWrapper
    from urllib3 import HTTPResponse

    settings = get_settings()
    monkeypatch.setattr(settings, "snaptrade_client_id", "fixture")
    monkeypatch.setattr(settings, "snaptrade_consumer_key", "fixture")
    account_id = "11111111-1111-4111-8111-111111111111"
    root = f"/accounts/{account_id}"
    activities = []

    def offline(self, *, resource_path, **kwargs):
        url = urlsplit(resource_path)
        queries = parse_qs(url.query)
        if url.path == "/snapTrade/login":
            assert kwargs["body"]["connectionType"] == "read"
            assert kwargs["body"]["broker"] == "INTERACTIVE-BROKERS-FLEX"
            payload = {"redirectURI": "https://example.test/portal"}
        elif url.path == "/authorizations":
            payload = [{"id": "test-broker"}]
        elif url.path == "/accounts":
            payload = [{"id": account_id, "brokerage_authorization": "test-broker"}]
        elif url.path == root + "/positions/all":
            payload = {"results": []}
        elif url.path == root + "/balances":
            payload = [{"cash": 5, "currency": {"code": "CAD"}}]
        elif url.path == root + "/activities":
            offset = int(queries["offset"][0])
            activities.append(offset)
            payload = {
                "data": [{"id": str(offset), "trade_date": queries["endDate"][0],
                          "amount": 2, "type": "DIVIDEND", "currency": {"code": "CAD"}}],
                "pagination": {"offset": offset, "limit": 1, "total": 2},
            }
        else:
            pytest.fail(f"Unexpected SDK endpoint {url.path}")
        response = HTTPResponse(
            status=200, body=json.dumps(payload).encode(), headers={"content-type": "application/json"}
        )
        return ResponseWrapper(response, 0.01)

    monkeypatch.setattr(ApiClient, "call_api", offline)
    url = await snaptrade.create_portal_url(user_id="demo", user_secret="fixture", broker="ibkr")
    assert url == "https://example.test/portal"
    result = await snaptrade.SnapTradeProvider().fetch_snapshot("snaptrade:test-broker:demo:fixture")
    account, = result.accounts
    assert (account.balance, account.currency) == (5, "CAD")
    assert activities == [0, 1]
    assert len(account.transactions) == 2


async def test_brokerage_portal_sync_and_position_failure(client, household, brokerage):
    headers, hh = household
    endpoint = "/v1/connections"
    params = {"household_id": hh}
    portal = await client.post(f"{endpoint}/snaptrade/portal", headers=headers,
                               json={**params, "broker": "wealthsimple"})
    assert portal.status_code == 200
    assert portal.json()["portal_url"] == "https://example.test/portal"
    call = brokerage.authentication.login_snap_trade_user.call_args.kwargs
    assert call["broker"] == "WEALTHSIMPLETRADE" and call["connection_type"] == "read"
    assert call["custom_redirect"].endswith(f"/connect?household={hh}&snaptrade=return")
    complete = {**params, "authorization_id": "test-broker"}
    created = await client.post(f"{endpoint}/snaptrade/complete", headers=headers, json=complete)
    assert created.status_code == 201
    connection = created.json()["id"]
    again = await client.post(f"{endpoint}/snaptrade/complete", headers=headers, json=complete)
    assert again.json()["id"] == connection

    async def fetch(path):
        response = await client.get(f"{endpoint}/{path}", headers=headers, params=params)
        assert response.status_code == 200
        return response.json()

    account, = await fetch("accounts")
    assert account["provider"] == "snaptrade" and account["sync_status"] == "active"
    assert account["last_synced_at"]
    assert account["balance"] == "1500.00" and account["currency"] == "USD"
    assert (await fetch("transactions"))["total"] == 1
    holding, = (await fetch("holdings"))["items"]
    assert holding["market_value"] == "1400.00"
    cash_flow = await client.get("/v1/metrics/cash-flow", headers=headers,
                                 params={**params, "currency": "USD"})
    assert cash_flow.json() == []  # Stock purchases aren't household spending.

    positions = brokerage.account_information.get_user_account_positions
    positions.side_effect = TimeoutError()
    failed = await client.post(f"{endpoint}/{connection}/sync", headers=headers)
    assert failed.status_code == 502
    assert (await fetch("holdings"))["items"] == [holding]
    assert (await fetch("accounts"))[0]["sync_status"] == "error"
    positions.side_effect = None
    positions.return_value = []
    retry = await client.post(f"{endpoint}/{connection}/sync", headers=headers)
    assert retry.status_code == 200
    assert (await fetch("holdings"))["items"] == []


async def test_unconfirmed_portal_return_does_not_create_connection(client, household, brokerage):
    headers, hh = household
    params = {"household_id": hh}
    response = await client.post(
        "/v1/connections/snaptrade/complete", headers=headers,
        json={**params, "authorization_id": "not-listed"},
    )
    assert response.status_code == 409
    connections = await client.get("/v1/connections/", headers=headers, params=params)
    assert connections.json() == []
    brokerage.account_information.list_user_accounts.assert_not_called()


async def test_failed_local_write_keeps_last_good_snapshot(client, household, brokerage, monkeypatch):
    from app.connections import service

    headers, hh = household
    params = {"household_id": hh}
    created = await client.post(
        "/v1/connections/snaptrade/complete", headers=headers,
        json={**params, "authorization_id": "test-broker"},
    )
    connection = created.json()["id"]
    before = created.json()["last_synced_at"]
    info = brokerage.account_information
    info.list_user_accounts.return_value.body[0]["balance"]["total"]["amount"] = 250
    info.get_user_account_positions.return_value = []

    async def fail_write(*args):
        raise RuntimeError("Fixture failure after applying the snapshot")

    monkeypatch.setattr(service, "enrich_transactions", fail_write)
    result = await client.post(f"/v1/connections/{connection}/sync", headers=headers)
    assert result.status_code == 502
    assert "Fixture failure" not in result.text
    response = await client.get("/v1/connections/accounts", headers=headers, params=params)
    account, = response.json()
    assert account["sync_status"] == "error" and account["last_synced_at"] == before
    assert account["balance"] == "1500.00"
    holdings = await client.get("/v1/connections/holdings", headers=headers, params=params)
    assert holdings.json()["items"][0]["market_value"] == "1400.00"


async def test_brokerage_unavailable_positions_and_reversed_dividend(brokerage):
    info = brokerage.account_information
    info.list_user_accounts.return_value.body[0]["sync_status"] = {
        "holdings": {"holdings_unavailable": True}
    }
    info.get_account_activities.return_value = {"data": [{
        "trade_date": date.today().isoformat(), "type": "DIVIDEND",
        "amount": -2, "currency": "USD",
    }]}
    account = await _snapshot(brokerage)
    assert account.holdings is None and account.balance == 1500
    assert account.transactions[0].amount == -2
    info.get_user_account_positions.assert_not_called()


def test_missing_credit_balance_is_not_available_credit():
    snapshot = _parse_plaid_snapshot(
        [{"account_id": "cc", "type": "credit", "balances": {"available": 9000}}],
        [], institution_name=None, request_id="fixture",
    )
    assert snapshot.accounts[0].balance is None
    assert snapshot.accounts[0].currency == "XXX"


async def test_plaid_link_exchange_paginated_refresh_and_reauth(client, household, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "plaid_client_id", "fixture")
    monkeypatch.setattr(settings, "plaid_secret", "fixture")
    calls = []

    async def fake_post(self, path, body):
        calls.append(path)
        if path == "/link/token/create":
            assert ("access_token" in body) != ("products" in body)
            return {"link_token": "sample-link"}
        if path == "/item/public_token/exchange":
            return {"access_token": "access-sandbox-test", "item_id": "item-fixture"}
        if path == "/item/get":
            return {"item": {"item_id": "item-fixture", "institution_id": "ins_fixture"}}
        if path == "/institutions/get_by_id":
            return {"institution": {"name": "Sample Bank", "country_codes": ["CA"]}}
        if path == "/accounts/get":
            return {"accounts": [
                {"account_id": "credit", "type": "credit", "name": "Card",
                 "balances": {"current": 50, "iso_currency_code": "USD"}},
                {"account_id": "bank", "type": "depository", "name": "Bank",
                 "balances": {"current": 100, "iso_currency_code": "USD"}},
            ]}
        assert path == "/transactions/sync"
        cursor = body.get("cursor")
        assert cursor in (None, "first-page", "done")
        return {
            "next_cursor": "first-page" if cursor is None else "done",
            "has_more": cursor is None,
            "transactions_update_status": "HISTORICAL_UPDATE_COMPLETE",
            "added": [] if cursor == "done" else [
                {"account_id": "credit", "transaction_id": "posted" if cursor else "pending",
                 "name": "Coffee", "amount": 5, "date": date.today().isoformat(),
                 "pending": cursor is None}
            ],
            "removed": [], "modified": [],
        }

    monkeypatch.setattr(PlaidProvider, "_post", fake_post)
    headers, hh = household
    base = "/v1/connections/plaid"
    params = {"household_id": hh}
    link = await client.post(f"{base}/link-token", headers=headers, json=params)
    assert link.json()["update_mode"] is False
    result = await client.post(base, headers=headers, json={**params, "public_token": "public-sandbox-fixture"})
    assert result.status_code == 201
    connection = result.json()["id"]
    link = await client.post(f"{base}/link-token", headers=headers,
                             json={**params, "connection_id": connection})
    assert link.json()["update_mode"] is True
    updated = await client.post(f"{base}/{connection}/reauth-complete", headers=headers)
    assert updated.status_code == 200
    assert calls.count("/transactions/sync") == 3
    txns = await client.get("/v1/connections/transactions", headers=headers, params=params)
    txn, = txns.json()["items"]
    assert txn["amount"] == "-5.00" and txn["currency"] == "USD"
    nw = await client.get("/v1/metrics/net-worth", headers=headers, params=params)
    assert nw.json()["totals"] == {"USD": "50.00"}
    assert nw.json()["total"] is None


def test_statement_cash_flow_cannot_substitute_for_balance():
    raw = "Date,Description,Amount\n2026-01-01,Coffee,-2\n"
    assert parse_bank_csv(raw, account_name="Coffee").accounts[0].balance is None


async def test_currency_scoped_reporting_and_plans(client, household, monkeypatch):
    headers, hh = household
    today = date.today()
    accounts = []
    for currency, amount, salary in [("CAD", -12, 50), ("USD", -30, 60)]:
        txns = [
            ProviderTransaction("spend", today, "TIM HORTONS #1", Decimal(amount), currency),
            ProviderTransaction("pay", today, "PAYROLL DEPOSIT ACME", Decimal(salary), currency),
            ProviderTransaction("future", today + timedelta(days=1), "PAYROLL", Decimal(999), currency),
        ]
        accounts.append(ProviderAccount(
            currency, currency, "chequing", currency, Decimal(salary), transactions=txns
        ))
    accounts.append(ProviderAccount("missing", "Other", "chequing", "CAD", None))
    snapshot = ProviderSnapshot("req", "Example", accounts)
    monkeypatch.setitem(app.dependency_overrides, get_provider, lambda: FakeProvider(snapshot))
    created = await client.post(
        "/v1/connections/", headers=headers, json={"household_id": hh, "login_id": "demo-seed:fixture"}
    )
    assert created.status_code == 201
    params = {"household_id": hh, "currency": "USD"}

    async def metric(path):
        result = await client.get(f"/v1/metrics/{path}", headers=headers, params=params)
        assert result.status_code == 200
        return result.json()

    nw = await metric("net-worth")
    assert nw["totals"] == {"USD": "60.00", "CAD": None}
    assert nw["total"] == "60.00" and nw["currency"] == "USD"
    summary = await metric("period-summary")
    assert Decimal(summary["net"]) == 30
    flow, = await metric("cash-flow")
    assert flow["currency"] == "USD" and Decimal(flow["net"]) == 30
    for name, amount in (("spending-by-category", 30), ("spending-by-merchant", 30),
                         ("income-by-category", 60)):
        rows = await metric(name)
        assert sum(Decimal(str(r["amount"])) for r in rows) == amount
        assert {r["currency"] for r in rows} == {"USD"}
    assert (await metric("sankey"))["income_total"] == 60
    budget = await client.post("/v1/budgets/", headers=headers,
                               json={**params, "propose_from_history": True})
    assert budget.json()["currency"] == "USD"
    status = await client.get("/v1/budgets/" + budget.json()["id"], headers=headers)
    item, = status.json()["categories"]
    assert Decimal(item["actual"]) == 30 and Decimal(item["target"]) == 10
    goal = await client.post("/v1/goals/", headers=headers,
                             json={**params, "name": "Travel", "target_amount": 600})
    scenario = await client.post("/v1/goals/" + goal.json()["id"] + "/scenario",
                                 headers=headers, json={})
    assert scenario.json()["current_surplus"] == 30
    assert scenario.json()["currency"] == "USD"


async def test_nightly_sync_skips_statements_and_recovers_after_failed_feed(client, household, monkeypatch):
    headers, hh = household
    params = {"household_id": hh}
    calls = []

    class Feed:
        async def fetch_snapshot(self, login_id):
            calls.append(login_id)
            if login_id == "bank-one" and calls.count(login_id) > 1:
                raise ProviderError("Temporary outage")
            return ProviderSnapshot("sample", "Fixture", [
                ProviderAccount("account", "Chequing", "chequing", "CAD", Decimal("50.00"))
            ])

    monkeypatch.setitem(app.dependency_overrides, get_provider, Feed)
    for login_id in ("bank-one", "bank-two"):
        created = await client.post(
            "/v1/connections/", headers=headers, json={**params, "login_id": login_id}
        )
        assert created.status_code == 201
    csv = "Date,Description,Amount,Currency\n2026-01-01,Coffee,-2,USD\n"
    imported = await client.post(
        "/v1/connections/import", headers=headers, data={**params, "account_name": "CSV"},
        files={"file": ("statement.csv", csv, "text/csv")},
    )
    assert imported.status_code == 201
    synced = await client.post("/v1/ops/sync-all", headers={"X-Ops-Token": "test-ops-token"})
    assert synced.json() == {"synced": 1, "failed": 1}
    assert calls == ["bank-one", "bank-two", "bank-one", "bank-two"]
    worth = await client.get("/v1/metrics/net-worth", headers=headers, params=params)
    assert worth.json()["totals"] == {"CAD": "100.00"}
    accounts = worth.json()["accounts"]
    assert accounts[0]["sync_status"] == "error"
    assert accounts[1]["sync_status"] == "active"
    assert accounts[2]["balance"] is None and accounts[2]["provider"] == "csv"
    txns = await client.get("/v1/connections/transactions", headers=headers, params=params)
    assert txns.json()["items"][0]["currency"] == "USD"
