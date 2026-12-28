"""Existing users can explore the private beta without providing their own data."""

from contextlib import aclosing
from uuid import uuid4

import httpx
import pytest
import pytest_asyncio

from app import main
from app.core.config import get_settings
from app.core.database import get_db
from tests.conftest import register_and_login

BANKS = "/v1/connections"
SAMPLE = BANKS + "/import/sample"


@pytest_asyncio.fixture
async def household(client, register_payload, monkeypatch):
    async def no_network(*args, **kwargs):
        pytest.fail("Private beta attempted an external request")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", no_network)
    tokens = await register_and_login(client, register_payload)
    client.headers["Authorization"] = f"Bearer {tokens['access_token']}"
    result = await client.get("/v1/households/")
    assert result.status_code == 200

    # Simulate a deployment with working provider configurations carried over.
    settings = get_settings()
    for name in (
        "plaid_client_id", "plaid_secret", "flinks_auth_key", "flinks_api_key",
        "snaptrade_client_id", "snaptrade_consumer_key", "resend_api_key",
    ):
        monkeypatch.setattr(settings, name, "fixture-provider-value")
    monkeypatch.setattr(settings, "email_from", "Woney <fixture@example.org>")
    assert settings.plaid_configured and settings.flinks_connect_url and settings.snaptrade_configured
    monkeypatch.setattr(settings, "beta_mode", True)
    return {"household_id": result.json()[0]["id"]}


async def listing(client, household, path):
    response = await client.get(BANKS + path, params=household)
    assert response.status_code == 200
    return response.json()


async def test_sample_preview_confirm_selected_rows_and_prevent_repeat(client, household):
    response = await client.post(SAMPLE + "/preview", json=household)
    assert response.status_code == 200
    assert "no-store" in response.headers["cache-control"]
    preview = response.json()
    assert preview["can_import"] and len(preview["rows"]) == 10
    assert {row["currency"] for row in preview["rows"]} == {"CAD"}
    assert await listing(client, household, "/accounts") == []

    chosen = [row for row in preview["rows"] if row["description"] == "UBER EATS"]
    assert len(chosen) == 2
    body = {**household, "preview_id": preview["preview_id"], "selected_ids": [r["id"] for r in chosen]}
    response = await client.post(SAMPLE + "/confirm", json=body)
    assert response.status_code == 201
    assert response.json()["imported_transactions"] == len(chosen)
    assert (await client.post(SAMPLE + "/confirm", json=body)).status_code == 409
    saved = await listing(client, household, "/transactions")
    assert saved["total"] == 2
    assert {item["raw_description"] for item in saved["items"]} == {"UBER EATS"}
    updated = (await client.post(SAMPLE + "/preview", json=household)).json()
    assert sum(row["already_imported"] for row in updated["rows"]) == 2
    assert updated["can_import"]


async def test_sample_requires_owner_review_and_server_generated_rows(client, household):
    foreign = {"household_id": str(uuid4())}
    assert (await client.post(SAMPLE + "/preview", json=foreign)).status_code == 404
    response = await client.post(SAMPLE + "/preview", json={**household, "purpose": "assistant"})
    assert response.status_code == 200
    assistant = response.json()
    assert assistant["rows"] and not assistant["can_import"]
    body = {
        **household, "preview_id": assistant["preview_id"], "selected_ids": [assistant["rows"][0]["id"]],
    }
    assert (await client.post(SAMPLE + "/confirm", json=body)).status_code == 409
    preview = (await client.post(SAMPLE + "/preview", json=household)).json()
    body.update(preview_id=preview["preview_id"], selected_ids=[preview["rows"][0]["id"]])
    for change, status in [
        (foreign, 403),
        ({"selected_ids": ["unknown"]}, 400),
        ({"rows": [{"amount": "9999"}]}, 422),
    ]:
        result = await client.post(SAMPLE + "/confirm", json={**body, **change})
        assert result.status_code == status
    assert await listing(client, household, "/") == []


async def test_repeat_demo_bank_preserves_history(client, household):
    body = {**household, "login_id": "demo-seed:scotia:180"}
    first = await client.post(BANKS + "/", json=body)
    assert first.status_code == 201
    assert first.json()["provider"] == "demo" and first.json()["status"] == "active"
    accounts = await listing(client, household, "/accounts")
    history = await listing(client, household, "/transactions")
    assert accounts and history["total"] > 0
    second = await client.post(BANKS + "/", json=body)
    assert second.status_code == 201
    assert second.json()["id"] == first.json()["id"]
    assert len(await listing(client, household, "/")) == 1
    assert await listing(client, household, "/accounts") == accounts
    assert await listing(client, household, "/transactions") == history


async def test_paused_personal_uploads_include_assistant_and_legacy_routes(client, household):
    for path, purpose in [
        ("", "import"), ("/preview", "import"), ("/preview", "assistant"), ("/confirm", "import"),
    ]:
        response = await client.post(
            BANKS + "/import" + path,
            data={**household, "purpose": purpose},
            files={"file": ("fixture.csv", b"date,description,amount\n2026-01-01,SAMPLE,10", "text/csv")},
        )
        assert response.status_code == 403
        assert "uploads are paused" in response.json()["detail"]
    assert await listing(client, household, "/") == []


async def test_paused_external_links_include_legacy_and_sandbox_routes(client, household):
    for path, extra in [
        ("/", {"login_id": "flinks-fixture"}),
        ("/flinks/portal", {}),
        ("/plaid/link-token", {}),
        ("/plaid/sandbox", {}),
        ("/plaid", {"public_token": "public-fixture"}),
        ("/snaptrade/portal", {}),
        ("/snaptrade/complete", {"authorization_id": "fixture-connection"}),
    ]:
        result = await client.post(BANKS + path, json={**household, **extra})
        assert result.status_code == 403, path
        assert "linking is paused" in result.json()["detail"]
    other = await client.post(BANKS + "/", json={**household, "login_id": "demo-seed:scotia:30"})
    assert other.status_code == 400
    assert await listing(client, household, "/") == []


async def test_private_readiness_and_registration_with_configured_providers(
    client, household, register_payload, monkeypatch,
):
    client.headers.pop("Authorization")
    async with aclosing(main.app.dependency_overrides[get_db]()) as sessions:
        session = await anext(sessions)
        monkeypatch.setattr(main, "get_engine", lambda: session.bind)
        response = await client.get("/healthz")
    assert response.status_code == 200
    status = response.json()
    assert status["private_beta"] and status["email_configured"]
    assert not status["email_signup_available"] and not status["statements_enabled"]
    assert status["flinks_connect_url"] is None
    for name in ("plaid", "flinks", "snaptrade"):
        assert status[f"{name}_configured"] is False
        assert status[f"{name}_mode"] == "disabled"
    assert "fixture-provider-value" not in response.text
    providers = await client.get("/v1/auth/oauth/providers")
    assert providers.json()["email_signup_available"] is False
    signup = await client.post("/v1/auth/register", json={**register_payload, "email": "new@example.org"})
    assert signup.status_code == 503
