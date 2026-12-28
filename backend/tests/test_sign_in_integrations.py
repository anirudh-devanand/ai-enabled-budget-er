"""Exercise public sign-in routes with disposable keys and a local HTTP transport."""

import json
import re
import time
from urllib.parse import parse_qs, urlparse

import httpx
import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec, rsa

from app.core.config import get_settings
from tests.conftest import complete_mfa_if_needed, register_and_login


ORIGIN = "https://woneyai.vercel.app"
REDIRECT = ORIGIN + "/login/oauth/callback"


def mock_provider(monkeypatch, handler):
    client_type = httpx.AsyncClient
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(
        httpx, "AsyncClient", lambda **kw: client_type(transport=transport, **kw)
    )


@pytest.mark.parametrize("provider", ["google", "microsoft", "apple"])
async def test_single_sign_on_roundtrip(client, monkeypatch, provider):
    settings = get_settings()
    monkeypatch.setattr(settings, f"{provider}_oauth_client_id", "fixture-client")
    if provider == "apple":
        monkeypatch.setattr(settings, "apple_oauth_team_id", "test-team")
        monkeypatch.setattr(settings, "apple_oauth_key_id", "test-key")
        monkeypatch.setattr(
            settings, "apple_oauth_private_key", ec.generate_private_key(ec.SECP256R1())
        )
        signing_key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
        jwk = jwt.algorithms.RSAAlgorithm.to_jwk(signing_key.public_key(), as_dict=True)
    else:
        monkeypatch.setattr(settings, f"{provider}_oauth_client_secret", "fixture-only")

    email = "sso@example.com"
    subject = "user-id"
    audience = "fixture-client"

    def provider_response(request):
        if request.url.path.endswith("/token"):
            data = parse_qs(request.content.decode())
            assert data["redirect_uri"] == [REDIRECT]
            assert data["grant_type"] == ["authorization_code"]
            if provider != "apple":
                return httpx.Response(200, json={"access_token": "local-fixture"})
            now = int(time.time())
            claims = {
                "iss": "https://appleid.apple.com",
                "aud": audience,
                "iat": now,
                "exp": now + 300,
                "sub": subject,
                "email_verified": "true",
            }
            if email:
                claims["email"] = email
            token = jwt.encode(claims, signing_key, algorithm="RS256", headers={"kid": "one"})
            return httpx.Response(200, json={"id_token": token})
        if request.url.host == "appleid.apple.com":
            assert request.url.path == "/auth/keys"
            return httpx.Response(200, json={"keys": [{**jwk, "kid": "one"}]})
        assert request.headers["Authorization"] == "Bearer local-fixture"
        if request.url.host == "graph.microsoft.com":
            return httpx.Response(200, json={"mail": email, "id": subject, "displayName": "A"})
        assert request.url.host == "openidconnect.googleapis.com"
        return httpx.Response(200, json={"email": email, "sub": subject, "email_verified": True})

    mock_provider(monkeypatch, provider_response)

    async def attempt(intent):
        result = await client.get("/v1/auth/oauth/providers", headers={"Origin": ORIGIN})
        assert result.headers["cache-control"] == "no-store"
        entry = next(p for p in result.json()["providers"] if p["id"] == provider)
        params = parse_qs(urlparse(entry["auth_url"]).query)
        if provider == "apple":
            assert params["response_mode"] == ["form_post"]
        return await client.post(
            f"/v1/auth/oauth/{provider}/callback",
            json={
                "code": "fixture-only",
                "state": params["state"][0],
                "redirect_uri": REDIRECT,
                "intent": intent,
            },
        )

    result = await attempt("signup")
    assert result.status_code == 200 and result.json()["mfa_required"]
    _, tokens = await complete_mfa_if_needed(client, result)
    headers = {"Authorization": f"Bearer {tokens['access_token']}"}
    me = await client.get("/v1/users/me", headers=headers)
    assert me.json()["email"] == email
    assert (await attempt("signup")).status_code == 409
    subject = "different-user"
    assert (await attempt("login")).status_code == 409
    subject = "user-id"
    if provider == "apple":
        audience = "another-client"
        assert (await attempt("login")).status_code == 502
        audience = "fixture-client"
        email = None  # Existing subject must not depend on first-use profile fields.
    result = await attempt("login")
    _, tokens = await complete_mfa_if_needed(client, result)
    headers = {"Authorization": f"Bearer {tokens['access_token']}"}
    again = await client.get("/v1/users/me", headers=headers)
    assert again.json()["id"] == me.json()["id"]


async def test_email_delivery_and_recovery(client, register_payload, monkeypatch):
    settings = get_settings()
    monkeypatch.setattr(settings, "env", "production")
    monkeypatch.setattr(settings, "beta_signups_enabled", True)
    monkeypatch.setattr(settings, "resend_api_key", "fixture-only")
    monkeypatch.setattr(settings, "email_from", "woney@example.com")
    sent = []

    def mail(request):
        assert str(request.url) == "https://api.resend.com/emails"
        payload = json.loads(request.content)
        assert payload["to"] == [register_payload["email"]]
        sent.append(payload["text"])
        return httpx.Response(200, json={"id": "example"})

    mock_provider(monkeypatch, mail)
    assert (await client.post("/v1/auth/register", json=register_payload)).status_code == 201
    first = (await client.post("/v1/auth/login", json=register_payload)).json()
    assert first["primary_method"] == "email" and first["dev_code"] is None
    assert f"{settings.mfa_challenge_minutes} minutes" in sent[-1]
    challenge = {"challenge_token": first["challenge_token"]}
    second = (await client.post("/v1/auth/mfa/resend", json=challenge)).json()
    otp = re.search(r"\b\d{6}\b", sent[-1])[0]
    old = await client.post("/v1/auth/mfa/verify", json={**challenge, "code": otp})
    assert old.status_code == 401
    verified = await client.post(
        "/v1/auth/mfa/verify",
        json={"challenge_token": second["challenge_token"], "code": otp},
    )
    assert verified.status_code == 200
    pending = (await client.post("/v1/auth/login", json=register_payload)).json()
    reset = await client.post(
        "/v1/auth/password-reset/request",
        json={"email": register_payload["email"]},
        headers={"Origin": ORIGIN},
    )
    assert reset.status_code == 200 and reset.json()["dev_reset_url"] is None
    url = next(line for line in sent[-1].splitlines() if line.startswith(ORIGIN))
    assert urlparse(url).path == "/reset-password"
    assert not urlparse(url).query
    token = parse_qs(urlparse(url).fragment)["token"][0]
    confirm = await client.post(
        "/v1/auth/password-reset/confirm",
        json={"token": token, "password": "New-Fixture-Password"},
    )
    assert confirm.status_code == 204
    assert (await client.post("/v1/auth/refresh", json={})).status_code == 401
    resend = await client.post(
        "/v1/auth/mfa/resend", json={"challenge_token": pending["challenge_token"]}
    )
    assert resend.status_code == 401


@pytest.mark.parametrize("method", ["password", "oauth-signup", "oauth-login"])
async def test_new_users_need_production_email_before_creation(
    client, register_payload, monkeypatch, method
):
    settings = get_settings()
    monkeypatch.setattr(settings, "env", "production")
    monkeypatch.setattr(settings, "beta_signups_enabled", True)
    monkeypatch.setattr(settings, "resend_api_key", "fixture-only")
    monkeypatch.setattr(settings, "email_from", None)

    async def profile(*args):
        return {"email": register_payload["email"], "sub": "new-user"}

    monkeypatch.setattr("app.auth.oauth.exchange_google_code", profile)
    mock_provider(monkeypatch, lambda request: httpx.Response(200, json={"id": "fixture"}))

    async def attempt(intent="signup"):
        if method == "password":
            return await client.post("/v1/auth/register", json=register_payload)
        return await client.post(
            "/v1/auth/oauth/google/callback",
            json={"code": "fixture", "intent": intent, "redirect_uri": REDIRECT},
        )

    blocked = await attempt("login" if method == "oauth-login" else "signup")
    assert blocked.status_code == 503
    assert blocked.json()["detail"] == (
        "Sign-up is temporarily unavailable because verification email is offline. "
        "Please try again later."
    )

    # The rejected attempt must leave the address available for a fresh sign-up.
    monkeypatch.setattr(settings, "email_from", "woney@example.com")
    created = await attempt()
    assert created.status_code == (201 if method == "password" else 200)
    monkeypatch.setattr(settings, "resend_api_key", None)
    assert (await attempt()).status_code == 409


async def test_production_email_failure_does_not_issue_inline_codes(
    client, register_payload, monkeypatch
):
    await register_and_login(client, register_payload)
    monkeypatch.setattr(get_settings(), "env", "production")
    monkeypatch.setattr(get_settings(), "resend_api_key", None)
    result = await client.post("/v1/auth/login", json=register_payload)
    assert result.status_code == 503
    assert "dev_code" not in result.json()
