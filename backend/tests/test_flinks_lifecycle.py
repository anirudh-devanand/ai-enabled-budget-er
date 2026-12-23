"""Exercise Flinks Connect and sync with an isolated Canadian test institution."""

import uuid
from decimal import Decimal

import pytest

from app.connections import flinks
from app.connections.provider import ProviderError
from app.core.config import get_settings
from tests.conftest import disable_mfa, register_and_login

BASE = "/v1/connections"
PORTAL = BASE + "/flinks/portal"


async def household(client, payload):
    tokens = await register_and_login(client, payload)
    headers = {"Authorization": "Bearer " + tokens["access_token"]}
    home = (await client.get("/v1/households/", headers=headers)).json()[0]["id"]
    return tokens, headers, {"household_id": home}


@pytest.fixture
def toolbox(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "flinks_api_key", "fake-data")
    monkeypatch.setattr(settings, "flinks_auth_key", "fake-auth")
    monkeypatch.setattr(flinks, "_POLL_INTERVAL_SECONDS", 0)
    monkeypatch.setattr(flinks, "_MAX_POLLS", 1)
    state = {"paths": [], "wait": True, "bank": "FlinksCapital"}

    async def call(self, client, path, *, token=None, body=None, poll=False):
        state["paths"].append(path)
        if path == "/GenerateAuthorizeToken":
            return 200, {"Token": "fake-once"}
        if path == "/Authorize":
            assert token == "fake-once"
            assert body["MostRecentCached"] is True
            return 200, {"RequestId": "synthetic-job"}
        if path == "/GetAccountsDetail":
            assert body == {
                "WithAccountIdentity": False, "WithKYC": False, "WithTransactions": True,
                "DaysOfTransactions": "Days365", "RequestId": "synthetic-job",
            }
            return 202, {}
        assert poll and path == "/GetAccountsDetailAsync/synthetic-job"
        if state["wait"]:
            return 202, {}
        return 200, {
            "InstitutionName": state["bank"],
            "Accounts": [
                {"Id": "chequing", "Type": "Chequing", "Category": "Operations",
                 "Currency": "CAD", "Balance": {"Current": 300}, "Transactions": [
                    {"Id": "in", "Description": "Income", "Date": "2026-10-01", "Credit": 1500},
                    {"Id": "out", "Description": "Cafe", "Date": "2026-10-02", "Debit": 4.55},
                    {"Id": "out", "Description": "Cafe", "Date": "2026-10-02", "Debit": 4.55},
                    {"Id": "hold", "Date": "2026-10-03", "Debit": 5, "IsPending": True},
                ]},
                {"Id": "card", "Category": "CreditCard", "Currency": "CAD",
                 "Balance": {"Current": 65, "Available": 4000}},
                {"Id": "debt", "Type": "LoanPersonal", "Currency": "CAD",
                 "Balance": {"Current": 200000}},
            ],
        }

    monkeypatch.setattr(flinks.FlinksProvider, "_call", call)
    return state


async def test_resume_dedupe_and_disconnect(client, register_payload, toolbox):
    _, headers, data = await household(client, register_payload)
    login = str(uuid.uuid4())
    request = {**data, "login_id": login}
    created = await client.post(BASE + "/", headers=headers, json=request)
    assert created.status_code == 201 and created.json()["status"] == "pending"
    assert login not in created.text and "synthetic-job" not in created.text
    cid = created.json()["id"]
    sync = f"{BASE}/{cid}/sync"
    toolbox["wait"] = False
    toolbox["paths"].clear()
    result = await client.post(sync, headers=headers)
    assert result.json()["status"] == "active" and result.json()["institution_name"] == "Flinks Capital"
    assert toolbox["paths"] == ["/GetAccountsDetailAsync/synthetic-job"]
    for _ in range(2):
        assert (await client.post(sync, headers=headers)).json()["status"] == "active"
    assert toolbox["paths"].count("/Authorize") == 2
    assert (await client.post(BASE + "/", headers=headers, json=request)).json()["id"] == cid
    second = await client.post(BASE + "/", headers=headers, json={**data, "login_id": str(uuid.uuid4())})
    assert second.status_code == 409 and second.json()["detail"] == "flinks_duplicate"
    accounts = (await client.get(BASE + "/accounts", headers=headers, params=data)).json()
    assert {a["type"]: Decimal(a["balance"]) for a in accounts} == {
        "chequing": 300, "credit": -65, "loan": -200000,
    }
    tx = (await client.get(BASE + "/transactions", headers=headers, params=data)).json()
    assert tx["total"] == 2
    assert {Decimal(t["amount"]) for t in tx["items"]} == {Decimal("-4.55"), 1500}
    disconnect = f"{BASE}/flinks/{cid}/disconnect"
    toolbox["paths"].clear()
    for _ in range(2):
        assert (await client.post(disconnect, headers=headers)).json()["status"] == "disconnected"
    assert (await client.post(sync, headers=headers)).status_code == 409
    assert (await client.post(PORTAL, headers=headers, json={**data, "connection_id": cid})).status_code == 409
    assert (await client.get(BASE + "/transactions", headers=headers, params=data)).json()["total"] == 2
    assert not toolbox["paths"]


async def test_owner_mfa_and_instance_isolation(client, register_payload, toolbox, monkeypatch):
    tokens, headers, data = await household(client, register_payload)
    _, other, _ = await household(client, dict(register_payload, email="other-flinks@example.org"))
    request = {**data, "login_id": str(uuid.uuid4())}
    assert (await client.post(BASE + "/", headers=other, json=request)).status_code == 404
    assert (await client.post(PORTAL, headers=other, json=data)).status_code == 404
    assert not toolbox["paths"]
    created = await client.post(BASE + "/", headers=headers, json=request)
    cid = created.json()["id"]
    disconnect = f"{BASE}/flinks/{cid}/disconnect"
    assert (await client.post(disconnect, headers=other)).status_code == 404
    monkeypatch.setattr(get_settings(), "flinks_base_url", "https://example-ca-api.private.fin.ag")
    toolbox["paths"].clear()
    assert (await client.post(f"{BASE}/{cid}/sync", headers=headers)).status_code == 502
    assert (await client.post(PORTAL, headers=headers, json={**data, "connection_id": cid})).status_code == 409
    await disable_mfa(client, tokens, register_payload["password"])
    for url, body in [(PORTAL, data), (BASE + "/", request), (disconnect, {})]:
        assert (await client.post(url, headers=headers, json=body)).status_code == 403
    assert not toolbox["paths"]


async def test_toolbox_accepts_only_its_dummy_institution(toolbox):
    provider = flinks.FlinksProvider()
    toolbox.update(wait=False, bank="Other Bank")
    login = provider.bind(str(uuid.uuid4()))
    with pytest.raises(ProviderError, match="Flinks Capital"):
        await provider.fetch_snapshot(login.encode())
    with pytest.raises(ProviderError, match="different"):
        await provider.fetch_snapshot(login.login_id)
