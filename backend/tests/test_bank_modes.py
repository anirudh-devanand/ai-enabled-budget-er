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
                "Institution": "FlinksCapital",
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


async def test_plaid_transport_and_reauth(monkeypatch, caplog):
    settings = get_settings()
    monkeypatch.setattr(settings, "plaid_client_id", "synthetic-client")
    monkeypatch.setattr(settings, "plaid_secret", "synthetic-secret")
    monkeypatch.setenv("RENDER_EXTERNAL_URL", "https://api.example.org")
    webhook = "https://api.example.org/v1/connections/plaid/webhook"
    assert settings.plaid_callback() == webhook

    def reply(request):
        assert request.url.host == "sandbox.plaid.com"
        assert request.headers["PLAID-CLIENT-ID"] == "synthetic-client"
        assert request.headers["PLAID-SECRET"] == "synthetic-secret"
        body = json.loads(request.content)
        assert "client_id" not in body and "secret" not in body
        if request.url.path == "/link/token/create":
            assert body["country_codes"] == ["CA"]
            if "access_token" in body:
                assert {"webhook", "products", "transactions"}.isdisjoint(body)
            else:
                assert body["webhook"] == webhook
                assert body["products"] == ["transactions"]
                assert body["transactions"]["days_requested"] == 365
            return httpx.Response(200, json={"link_token": "local"})
        if request.url.path == "/sandbox/public_token/create":
            assert body["institution_id"] == "ins_43"
            assert body["initial_products"] == ["transactions"]
            assert body["options"]["webhook"] == webhook
            return httpx.Response(200, json={"public_token": "local-public"})
        return httpx.Response(400, json={
            "error_code": "INVALID_API_KEYS", "error_message": "synthetic-secret",
            "request_id": "unknown synthetic-secret",
        })

    transport(monkeypatch, reply)
    provider = PlaidProvider()
    assert await provider.create_link_token(client_user_id="user") == "local"
    assert await provider.create_link_token(client_user_id="user", access_token="local") == "local"
    assert await provider.create_canadian_sample() == "local-public"
    with pytest.raises(ProviderError) as caught:
        await provider.exchange_public_token("local-public")
    assert caught.value.code == "INVALID_API_KEYS" and "INVALID_API_KEYS" in caplog.text
    assert "synthetic-secret" not in caplog.text + str(caught.value)
    monkeypatch.setattr(settings, "plaid_products", "transactions,auth")
    with pytest.raises(ProviderError):
        await provider.create_link_token(client_user_id="user")
    monkeypatch.setattr(settings, "plaid_env", "production")
    with pytest.raises(ProviderError):
        await provider.create_canadian_sample()
