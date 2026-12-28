"""Synthetic transactional delivery through an in-process HTTP transport only."""

import json
import re
import secrets

import httpx
import pytest

from app.account import email
from app.core.config import get_settings


@pytest.fixture
def brevo(monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "env", "production")
    monkeypatch.setattr(settings, "email_provider", "brevo")
    monkeypatch.setattr(settings, "brevo_api_key", secrets.token_hex(12))
    monkeypatch.setattr(settings, "brevo_email_from", "Woney Demo <verify@example.org>")
    # Both providers are present, only Brevo should see the request.
    monkeypatch.setattr(settings, "email_from", "old@example.org")
    monkeypatch.setattr(settings, "resend_api_key", secrets.token_hex(12))

    async def no_network(*_, **__):
        pytest.fail("Unexpected network request")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", no_network)
    return settings


def intercept(monkeypatch, handler):
    client_type = httpx.AsyncClient

    def create_client(**kwargs):
        assert kwargs["follow_redirects"] is False
        assert kwargs["trust_env"] is False
        assert 0 < kwargs["timeout"] <= 15
        return client_type(transport=httpx.MockTransport(handler), **kwargs)

    monkeypatch.setattr(httpx, "AsyncClient", create_client)


async def test_brevo_private_signup_and_verification_flow(
    client, register_payload, brevo, monkeypatch, caplog,
):
    messages = []

    def accept(request):
        assert request.method == "POST"
        assert str(request.url) == "https://api.brevo.com/v3/smtp/email"
        assert request.headers["api-key"] == brevo.brevo_api_key
        assert "authorization" not in request.headers
        assert request.headers["content-type"] == "application/json"
        payload = json.loads(request.content)
        assert set(payload) == {"sender", "to", "subject", "textContent"}
        assert payload["sender"] == {"name": "Woney Demo", "email": "verify@example.org"}
        assert payload["to"] == [{"email": register_payload["email"], "contactPixelTrackingConsent": False}]
        assert not re.search(r"\d{6}|#token=", payload["subject"])
        messages.append(payload["textContent"])
        return httpx.Response(201, json={"messageId": "test-only-id"})

    intercept(monkeypatch, accept)
    assert email.email_configured() and email.public_email_available()
    providers = await client.get("/v1/auth/oauth/providers")
    assert providers.json()["email_signup_available"] is False
    assert (await client.post("/v1/auth/register", json=register_payload)).status_code == 503
    assert not messages

    monkeypatch.setattr(brevo, "beta_signups_enabled", True)
    assert (await client.post("/v1/auth/register", json=register_payload)).status_code == 201
    monkeypatch.setattr(brevo, "beta_signups_enabled", False)
    login = await client.post("/v1/auth/login", json=register_payload)
    assert login.status_code == 200
    challenge = login.json()
    assert challenge["primary_method"] == "email" and challenge["dev_code"] is None
    assert len(messages) == 1
    code = re.search(r"\b\d{6}\b", messages.pop())[0]
    assert code not in login.text
    body = {"challenge_token": challenge["challenge_token"], "code": code}
    verified = await client.post("/v1/auth/mfa/verify", json=body)
    assert verified.status_code == 200
    assert (await client.post("/v1/auth/mfa/verify", json=body)).status_code == 401

    auth = {"Authorization": "Bearer " + verified.json()["access_token"]}
    deletion = await client.post("/v1/account/delete/request", headers=auth)
    assert deletion.status_code == 200 and deletion.json()["delivery"] == "email"
    assert deletion.json()["code"] is None and "deletion" in messages.pop()
    reset = await client.post("/v1/auth/password-reset/request", json={"email": register_payload["email"]})
    assert reset.status_code == 200 and reset.json()["dev_reset_url"] is None
    assert "/reset-password#token=" in messages.pop()
    assert not messages
    for value in (brevo.brevo_api_key, brevo.resend_api_key, register_payload["email"], code, "#token="):
        assert value not in caplog.text


@pytest.mark.parametrize("key, sender", [
    (None, "verify@example.org"),
    ("invalid\nheader", "verify@example.org"),
    ("fake", None),
    ("fake", "bad address"),
    ("fake", "verify@example.org,other@example.org"),
    ("fake", "Verify <verify@example.org>\r\nBcc: other@example.org"),
    ("fake", "Woney <onboarding@RESEND.DEV>"),
])
async def test_brevo_invalid_settings_never_use_resend(brevo, monkeypatch, key, sender):
    monkeypatch.setattr(brevo, "brevo_api_key", key)
    monkeypatch.setattr(brevo, "brevo_email_from", sender)
    assert not email.email_configured()
    assert not email.public_email_available()
    assert not await email.send_login_mfa_code("recipient@example.org", "unused")


async def test_brevo_plain_sender_and_single_recipient(brevo, monkeypatch):
    monkeypatch.setattr(brevo, "brevo_email_from", "verify@example.org")
    assert email.public_email_available()
    assert not await email.send_login_mfa_code("a@example.org,b@example.org", "unused")

    def accept(request):
        assert json.loads(request.content)["sender"] == {"name": "Woney", "email": "verify@example.org"}
        return httpx.Response(201, json={"messageId": "test-only-id"})

    intercept(monkeypatch, accept)
    assert await email.send_login_mfa_code("recipient@example.org", "unused")


@pytest.mark.parametrize("failure", ["timeout", "redirect", "throttled", "html", "empty", "blank", "invalid"])
async def test_brevo_failed_response_is_private_and_never_retried(
    client, register_payload, brevo, monkeypatch, caplog, failure,
):
    calls = []
    sensitive = [brevo.brevo_api_key, brevo.resend_api_key, register_payload["email"], "verify@example.org"]

    def reject(request):
        calls.append(str(request.url))
        sensitive.append(re.search(r"\b\d{6}\b", json.loads(request.content)["textContent"])[0])
        if failure == "timeout":
            raise httpx.ReadTimeout(" ".join(sensitive))
        if failure == "redirect":
            return httpx.Response(307, headers={"Location": "https://example.org"})
        if failure == "throttled":
            return httpx.Response(429, json={"message": sensitive, "messageId": "misleading-id"})
        if failure == "html":
            return httpx.Response(201, text=" ".join(sensitive))
        if failure == "empty":
            return httpx.Response(201, json={})
        if failure == "blank":
            return httpx.Response(201, json={"messageId": " "})
        return httpx.Response(201, json=["invalid"])

    intercept(monkeypatch, reject)
    monkeypatch.setattr(brevo, "beta_signups_enabled", True)
    assert (await client.post("/v1/auth/register", json=register_payload)).status_code == 201
    login = await client.post("/v1/auth/login", json=register_payload)
    assert login.status_code == 503
    assert calls == ["https://api.brevo.com/v3/smtp/email"]
    assert "dev_code" not in login.text and "challenge_token" not in login.text
    for value in sensitive:
        assert value not in caplog.text and value not in login.text
