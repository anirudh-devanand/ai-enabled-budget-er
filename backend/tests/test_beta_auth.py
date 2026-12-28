"""Exercise beta sign-in with disposable identities and no network calls."""

import time
from datetime import UTC, datetime, timedelta

import jwt
import pyotp
import pytest
from cryptography.hazmat.primitives.asymmetric import rsa
from sqlalchemy import select, update

from app.account.email import public_email_available
from app.auth import google_identity
from app.auth.models import GoogleLoginNonce, MfaLoginChallenge
from app.core.config import get_settings
from app.core.database import get_db
from app.main import app
from app.users.models import User
from tests.conftest import disable_mfa, register_and_login

AUTH = "/v1/auth"
OAUTH = AUTH + "/oauth"
REDIRECT = "https://woneyai.vercel.app/login/oauth/callback"


def production_mail(monkeypatch, *, allow_signup=False):
    settings = get_settings()
    monkeypatch.setattr(settings, "env", "production")
    monkeypatch.setattr(settings, "beta_signups_enabled", allow_signup)
    monkeypatch.setattr(settings, "resend_api_key", "fixture-only")
    monkeypatch.setattr(settings, "email_from", "Woney <test@example.org>")
    sent = []

    async def send(_, code):
        sent.append(code)
        return True

    monkeypatch.setattr("app.account.email.send_login_mfa_code", send)
    return sent


def fake_profile(monkeypatch, register_payload):
    async def profile(*_):
        return {"email": register_payload["email"], "sub": "provider-subject"}

    monkeypatch.setattr("app.auth.oauth.exchange_google_code", profile)


async def oauth(client):
    return await client.post(
        OAUTH + "/google/callback", json={"code": "fixture", "redirect_uri": REDIRECT}
    )


async def verify(client, challenge, code):
    return await client.post(AUTH + "/mfa/verify", json={"challenge_token": challenge, "code": code})


@pytest.mark.parametrize("sender", [
    "onboarding@resend.dev", "Woney <Onboarding@RESEND.DEV>", "a@test.resend.dev", "invalid"
])
async def test_test_sender_rejects_new_email_and_oauth_accounts(
    client, register_payload, monkeypatch, sender
):
    fake_profile(monkeypatch, register_payload)
    sent = production_mail(monkeypatch, allow_signup=True)
    monkeypatch.setattr(get_settings(), "email_from", sender)
    assert not public_email_available()
    assert not (await client.get(OAUTH + "/providers")).json()["email_signup_available"]
    assert (await client.post(AUTH + "/register", json=register_payload)).status_code == 503
    assert (await oauth(client)).status_code == 503
    assert not sent


async def test_private_beta_existing_account_login_still_requires_verification(
    client, register_payload, monkeypatch
):
    tokens = await register_and_login(client, register_payload)
    await disable_mfa(client, tokens, register_payload["password"])
    sent = production_mail(monkeypatch)
    fake_profile(monkeypatch, {**register_payload, "email": "other@example.org"})
    assert public_email_available()
    assert not (await client.get(OAUTH + "/providers")).json()["email_signup_available"]
    assert (await client.post(AUTH + "/register", json=register_payload)).status_code == 503
    assert (await oauth(client)).status_code == 503
    monkeypatch.setattr(get_settings(), "email_from", "onboarding@resend.dev")
    challenge = (await client.post(AUTH + "/login", json=register_payload)).json()
    assert challenge["primary_method"] == "email" and challenge["dev_code"] is None
    assert len(sent) == 1 and "access_token" not in challenge
    browser = {"challenge_token": challenge["challenge_token"]}
    assert (await client.post(OAUTH + "/handoff", json=browser)).status_code == 401
    response = await verify(client, browser["challenge_token"], sent[0])
    assert response.status_code == 200
    auth = {"Authorization": "Bearer " + response.json()["access_token"]}
    result = await client.post(AUTH + "/mfa/disable", headers=auth, json=register_payload)
    assert result.status_code == 403


async def test_oauth_handoff_is_one_use_and_requires_second_factor(
    client, register_payload, monkeypatch
):
    sent = production_mail(monkeypatch, allow_signup=True)
    fake_profile(monkeypatch, register_payload)
    result = await oauth(client)
    assert result.status_code == 200 and len(sent) == 1
    original = result.json()["challenge_token"]
    handoff = await client.post(OAUTH + "/handoff", json={"challenge_token": original})
    assert handoff.status_code == 200 and handoff.headers["cache-control"] == "no-store"
    pair = handoff.json()["pairing_code"]
    assert len(pair) == 12 and pair.isalnum()
    assert (await verify(client, original, sent[0])).status_code == 401
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": "0" * 12})).status_code == 401
    grouped = "-".join(pair[i:i + 4] for i in range(0, 12, 4)).lower()
    claimed = await client.post(OAUTH + "/claim", json={"pairing_code": grouped})
    assert claimed.status_code == 200 and claimed.headers["cache-control"] == "no-store"
    assert claimed.json()["primary_method"] == "email" and claimed.json()["dev_code"] is None
    assert "access_token" not in claimed.json() and len(sent) == 1
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": pair})).status_code == 401
    mobile = claimed.json()["challenge_token"]
    assert (await client.post(OAUTH + "/handoff", json={"challenge_token": mobile})).status_code == 401
    assert (await verify(client, original, sent[0])).status_code == 401
    assert (await verify(client, mobile, sent[0])).status_code == 200
    assert (await verify(client, mobile, sent[0])).status_code == 401


async def test_pairing_expires_with_mfa_window(client, register_payload, monkeypatch):
    production_mail(monkeypatch, allow_signup=True)
    fake_profile(monkeypatch, register_payload)
    original = (await oauth(client)).json()["challenge_token"]
    handoff = await client.post(OAUTH + "/handoff", json={"challenge_token": original})
    db_gen = app.dependency_overrides[get_db]()
    session = await db_gen.__anext__()
    try:
        await session.execute(
            update(MfaLoginChallenge).values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await session.commit()
    finally:
        await db_gen.aclose()
    pair = handoff.json()["pairing_code"]
    assert (await client.post(OAUTH + "/claim", json={"pairing_code": pair})).status_code == 401


async def test_authenticator_enrollment_prevents_email_downgrade_and_replay(
    client, register_payload, monkeypatch
):
    tokens = await register_and_login(client, register_payload)
    auth = {"Authorization": "Bearer " + tokens["access_token"]}
    sent = production_mail(monkeypatch)
    pending = (await client.post(AUTH + "/login", json=register_payload)).json()["challenge_token"]
    enrollment = await client.post(AUTH + "/mfa/enroll", headers=auth)
    assert enrollment.headers["cache-control"] == "no-store"
    totp = pyotp.TOTP(enrollment.json()["secret"])
    before = datetime.now(UTC) - timedelta(seconds=30)
    activated = await client.post(AUTH + "/mfa/activate", headers=auth, json={"code": totp.at(before)})
    assert activated.status_code == 200
    assert (await verify(client, pending, sent[0])).status_code == 401
    login = (await client.post(AUTH + "/login", json=register_payload)).json()
    assert login["primary_method"] == "totp" and login["totp_available"]
    assert len(sent) == 1 and login["dev_code"] is None
    resend = await client.post(AUTH + "/mfa/resend", json={"challenge_token": login["challenge_token"]})
    assert resend.status_code == 409 and len(sent) == 1
    now = totp.now()
    assert (await verify(client, login["challenge_token"], now)).status_code == 200
    again = (await client.post(AUTH + "/login", json=register_payload)).json()["challenge_token"]
    assert (await verify(client, again, now)).status_code == 401
    old_codes = activated.json()["recovery_codes"]
    assert (await client.post(AUTH + "/mfa/recovery-codes", headers=auth)).status_code == 422
    renewed = await client.post(AUTH + "/mfa/recovery-codes", headers=auth, json={"code": old_codes[0]})
    assert renewed.status_code == 200 and renewed.headers["cache-control"] == "no-store"
    assert (await verify(client, again, old_codes[1])).status_code == 401
    assert (await verify(client, again, renewed.json()["recovery_codes"][0])).status_code == 200


async def test_delivery_failure_preserves_old_challenge_and_blocks_inline_deletion(
    client, register_payload, monkeypatch
):
    tokens = await register_and_login(client, register_payload)
    auth = {"Authorization": "Bearer " + tokens["access_token"]}
    sent = production_mail(monkeypatch)
    pending = (await client.post(AUTH + "/login", json=register_payload)).json()["challenge_token"]

    async def unavailable(*_):
        return False

    monkeypatch.setattr("app.account.email.send_login_mfa_code", unavailable)
    monkeypatch.setattr("app.account.service.send_deletion_code", unavailable)
    resend = await client.post(AUTH + "/mfa/resend", json={"challenge_token": pending})
    assert resend.status_code == 503 and "dev_code" not in resend.json()
    assert (await verify(client, pending, sent[0])).status_code == 200
    delete = await client.post("/v1/account/delete/request", headers=auth)
    assert delete.status_code == 503 and "code" not in delete.json()

ORIGIN = {"Origin": "https://woneyai.vercel.app"}
GOOGLE = OAUTH + "/google"


@pytest.fixture
def sign_google(monkeypatch, register_payload):
    settings = get_settings()
    monkeypatch.setattr(settings, "google_oauth_client_id", "google-web-fixture")
    monkeypatch.setattr(settings, "google_oauth_client_secret", None)
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwk = jwt.algorithms.RSAAlgorithm.to_jwk(key.public_key(), as_dict=True)
    monkeypatch.setattr(
        google_identity._google_keys, "fetch_data", lambda: {"keys": [{**jwk, "kid": "fixture"}]}
    )

    def sign(nonce, **overrides):
        now = int(time.time())
        claims = {
            "sub": "google-user", "email": register_payload["email"],
            "email_verified": True, "iat": now, "exp": now + 600,
            "iss": "https://accounts.google.com", "aud": settings.google_oauth_client_id,
            "nonce": nonce, **overrides,
        }
        return jwt.encode(claims, key, algorithm="RS256", headers={"kid": "fixture"})

    return sign


async def nonce(client):
    response = await client.post(GOOGLE + "/nonce", headers=ORIGIN, json={})
    assert response.status_code == 200 and response.headers["cache-control"] == "no-store"
    return response.json()["nonce"]


async def submit(client, token):
    return await client.post(GOOGLE + "/id-token", headers=ORIGIN, json={"credential": token})


async def test_google_popup_existing_verified_password_user_still_requires_mfa(
    client, monkeypatch, sign_google, register_payload
):
    await register_and_login(client, register_payload)
    sent = production_mail(monkeypatch)
    auth = await client.get(OAUTH + "/providers", headers=ORIGIN)
    google = next(p for p in auth.json()["providers"] if p["id"] == "google")
    assert google["enabled"] and google["auth_url"] is None
    assert google["client_id"] == "google-web-fixture"
    assert not auth.json()["email_signup_available"]
    identity = sign_google(await nonce(client))
    response = await submit(client, identity)
    assert response.status_code == 200 and response.json()["mfa_required"]
    assert "access_token" not in response.json() and len(sent) == 1
    assert (await submit(client, identity)).status_code == 401
    assert len(sent) == 1
    verified = await verify(client, response.json()["challenge_token"], sent[0])
    assert verified.status_code == 200
    db_gen = app.dependency_overrides[get_db]()
    session = await db_gen.__anext__()
    try:
        user = (await session.scalars(select(User))).one()
        assert user.oauth_provider is None and user.oauth_subject is None
        assert user.password_hash is not None
    finally:
        await db_gen.aclose()


async def test_google_popup_checks_origin_signer_claims_expiry_and_signup(
    client, monkeypatch, sign_google, register_payload
):
    sent = production_mail(monkeypatch)
    assert (await client.post(GOOGLE + "/nonce", json={})).status_code == 403
    n = await nonce(client)
    valid = sign_google(n)
    wrong_origin = {"Origin": "https://example.org"}
    assert (await client.post(GOOGLE + "/id-token", headers=wrong_origin, json={"credential": valid})).status_code == 403
    for invalid in [
        sign_google(n, aud="other"), sign_google(n, azp="other"), sign_google(n, exp=1),
        sign_google(n, email_verified=False), sign_google(n, iss="other"),
        sign_google("x" * 43), "malformed",
    ]:
        assert (await submit(client, invalid)).status_code == 401
    assert (await submit(client, valid)).status_code == 503
    assert not sent
    monkeypatch.setattr(get_settings(), "beta_signups_enabled", True)
    # A password address reserved without having completed MFA cannot be claimed by Google.
    assert (await client.post(AUTH + "/register", json=register_payload)).status_code == 201
    assert (await submit(client, sign_google(await nonce(client)))).status_code == 409
    assert not sent
    signed = sign_google(await nonce(client), email="new@example.org")
    db_gen = app.dependency_overrides[get_db]()
    session = await db_gen.__anext__()
    try:
        await session.execute(
            update(GoogleLoginNonce).values(expires_at=datetime.now(UTC) - timedelta(seconds=1))
        )
        await session.commit()
    finally:
        await db_gen.aclose()
    assert (await submit(client, signed)).status_code == 401
    new_account = await submit(client, sign_google(await nonce(client), email="new@example.org"))
    assert new_account.status_code == 200 and len(sent) == 1
    assert (await verify(client, new_account.json()["challenge_token"], sent[0])).status_code == 200
    # Different subjects never take over a bound identity, even with a verified matching email.
    different = sign_google(await nonce(client), email="new@example.org", sub="different")
    assert (await submit(client, different)).status_code == 409
    assert len(sent) == 1
