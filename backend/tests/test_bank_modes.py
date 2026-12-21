"""Provider contracts via synthetic, local HTTP transports only."""

import json
import uuid
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

from app.connections import flinks
from app.connections.plaid import PlaidProvider
from app.connections.provider import ProviderError
from app.core.config import Settings, get_settings
from tests.conftest import register_and_login


def transport(monkeypatch, reply):
    cls = httpx.AsyncClient
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kwargs: cls(transport=httpx.MockTransport(reply), **kwargs)
    )


def test_modes_require_compatible_settings():
    settings = Settings(
        _env_file=None,
        plaid_client_id="fixture",
        plaid_secret="fixture",
        flinks_auth_key="fixture",
        flinks_api_key="fixture",
    )
    assert settings.plaid_mode == settings.flinks_mode == "test"
    settings.flinks_base_url = "https://example-api.private.fin.ag/"
    settings.plaid_env = "production"
    assert settings.plaid_mode == settings.flinks_mode == "live"
    settings.flinks_base_url = "https://unconfigured.example"
    settings.plaid_env = "invalid"
    assert not settings.flinks_connect_url and not settings.plaid_configured


async def test_flinks_flow_and_reconnect(client, register_payload, monkeypatch):
    login = await register_and_login(client, register_payload)
    headers = {"Authorization": "Bearer " + login["access_token"]}
    household = (await client.get("/v1/households/", headers=headers)).json()[0]["id"]
    payload = {"household_id": household}
    path = "/v1/connections/flinks/portal"
    assert (await client.post(path, headers=headers, json=payload)).status_code == 503
    settings = get_settings()
    monkeypatch.setattr(settings, "flinks_auth_key", "fixture-only")
    monkeypatch.setattr(settings, "flinks_api_key", "fixture-data")
    monkeypatch.setattr(flinks, "_POLL_INTERVAL_SECONDS", 0)
    issued = []
    challenge = False

    def reply(request):
        assert request.url.host == "toolbox-api.private.fin.ag"
        if request.url.path.endswith("GenerateAuthorizeToken"):
            assert request.headers["flinks-auth-key"] == "fixture-only"
            issued.append(uuid.uuid4().hex)
            return httpx.Response(200, json={"Token": issued[-1]})
        if request.url.path.endswith("Authorize"):
            assert request.headers["flinks-auth-key"] == issued[-1]
            body = json.loads(request.content)
            if not body["MostRecentCached"]:
                assert body["Save"] and body["directRefresh"]
                return httpx.Response(203, json={"RequestId": "mfa-session"})
            return httpx.Response(203 if challenge else 200, json={"RequestId": "one-session"})
        assert "flinks-auth-key" not in request.headers
        assert request.headers["x-api-key"] == "fixture-data"
        if request.url.path.endswith("GetAccountsDetail"):
            return httpx.Response(202, json={})
        assert request.url.path.endswith("GetAccountsDetailAsync/one-session")
        return httpx.Response(
            200,
            json={
                "Institution": "Fixture",
                "Accounts": [
                    {"Id": "one", "Title": "Checking", "Balance": {"Current": 31}, "Currency": "CAD"}
                ],
            },
        )

    transport(monkeypatch, reply)
    portal = await client.post(path, headers=headers, json=payload)
    assert portal.status_code == 200 and "no-store" in portal.headers["cache-control"]
    link = urlparse(portal.json()["portal_url"])
    assert link.hostname == "toolbox-iframe.private.fin.ag"
    assert parse_qs(link.query)["authorizeToken"] == [issued[0]]
    result = await client.post(
        "/v1/connections/", headers=headers, json={**payload, "login_id": str(uuid.uuid4())}
    )
    assert result.status_code == 201 and result.json()["provider"] == "flinks"
    assert len(issued) == 2
    connection = result.json()["id"]
    challenge = True
    retry = await client.post(f"/v1/connections/{connection}/sync", headers=headers)
    assert retry.status_code == 409 and retry.json()["detail"]["code"] == "FLINKS_LOGIN_REQUIRED"
    portal = await client.post(path, headers=headers, json={**payload, "connection_id": connection})
    query = parse_qs(urlparse(portal.json()["portal_url"]).query)
    assert query["requestId"] == ["mfa-session"] and query["authorizeToken"] == [issued[-1]]
    assert len(issued) == 5
    challenge = False
    assert (await client.post(f"/v1/connections/{connection}/sync", headers=headers)).status_code == 200


async def test_plaid_link_exchange_pagination_and_reauth(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "plaid_client_id", "fixture")
    monkeypatch.setattr(settings, "plaid_secret", "fixture")
    renew = False

    def reply(request):
        assert request.url.host == "sandbox.plaid.com"
        body = json.loads(request.content)
        if request.url.path == "/link/token/create":
            assert ("access_token" in body) != ("products" in body)
            return httpx.Response(200, json={"link_token": "local"})
        if request.url.path == "/item/public_token/exchange":
            return httpx.Response(200, json={"access_token": "local-account"})
        if renew:
            return httpx.Response(400, json={"error_code": "ITEM_LOGIN_REQUIRED"})
        if request.url.path == "/item/get":
            return httpx.Response(200, json={"item": {}})
        if request.url.path == "/accounts/get":
            return httpx.Response(
                200,
                json={
                    "accounts": [
                        {
                            "account_id": "fixture",
                            "balances": {"current": 12, "iso_currency_code": "USD"},
                        }
                    ]
                },
            )
        assert request.url.path == "/transactions/get"
        offset = body["options"]["offset"]
        return httpx.Response(
            200,
            json={
                "transactions": [
                    {
                        "transaction_id": "t" + str(offset),
                        "date": "2025-04-11",
                        "account_id": "fixture",
                        "amount": 1 + offset,
                    }
                ],
                "total_transactions": 2,
            },
        )

    transport(monkeypatch, reply)
    provider = PlaidProvider()
    assert await provider.create_link_token(client_user_id="user") == "local"
    account = await provider.exchange_public_token("local")
    data = await provider.fetch_snapshot(account)
    assert [t.amount for t in data.accounts[0].transactions] == [-1, -2]
    renew = True
    with pytest.raises(ProviderError) as caught:
        await provider.fetch_snapshot(account)
    assert caught.value.code == "ITEM_LOGIN_REQUIRED"
    assert await provider.create_link_token(client_user_id="user", access_token=account) == "local"
