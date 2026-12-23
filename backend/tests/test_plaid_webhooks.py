"""No network. Use a temporary signing key and the test app's SQLite database."""

import hashlib
import json
import time
from contextlib import asynccontextmanager
from types import SimpleNamespace

import jwt
import pytest
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import select

from app.connections import plaid_webhooks as hooks
from app.connections.models import Account, BankConnection, Transaction
from app.connections.provider import ProviderError
from app.core.database import get_db
from app.core.security import decrypt_secret, encrypt_secret
from app.households.models import Household
from app.main import app

URL = "/v1/connections/plaid/webhook"


def notice(code="SYNC_UPDATES_AVAILABLE", **changes):
    return json.dumps({
        "webhook_type": "TRANSACTIONS" if code == "SYNC_UPDATES_AVAILABLE" else "ITEM",
        "webhook_code": code,
        "item_id": "test-item",
        "environment": "sandbox",
        **changes,
    }, indent=2).encode()


def signed(bank, raw, *, kid="test-key", issuer=None, **claims):
    token = jwt.encode({
        "iat": int(time.time()),
        "request_body_sha256": hashlib.sha256(raw).hexdigest(),
        **claims,
    }, issuer or bank.signer, algorithm="ES256", headers={"kid": kid})
    return {"pLaId-VeRiFiCaTiOn": token}


@pytest.fixture
async def bank(client, monkeypatch):
    settings = hooks.get_settings()
    monkeypatch.setattr(settings, "plaid_client_id", "synthetic")
    monkeypatch.setattr(settings, "plaid_secret", "synthetic")
    monkeypatch.setattr(settings, "plaid_env", "sandbox")
    hooks._keys.clear()
    hooks._lookups.clear()
    hooks._deliveries.clear()
    session = asynccontextmanager(app.dependency_overrides[get_db])
    monkeypatch.setattr(hooks, "get_session_factory", lambda: session)
    async with session() as db:
        household = Household(name="Webhook test")
        db.add(household)
        await db.flush()
        connection = BankConnection(
            household_id=household.id, provider="plaid", institution_name="Test bank",
            plaid_env="sandbox", plaid_item_id="test-item",
            login_id_encrypted=encrypt_secret("access-sandbox-synthetic"),
        )
        db.add(connection)
        await db.commit()

    signer = ec.generate_private_key(ec.SECP256R1())
    state = SimpleNamespace(
        signer=signer, session=session, connection_id=connection.id,
        key=jwt.algorithms.ECAlgorithm.to_jwk(signer.public_key(), as_dict=True),
        calls=[], cursors=[], error=None, unavailable=False,
    )
    state.key.update(alg="ES256", kid="test-key", use="sig", expired_at=None)

    async def post(self, path, body):
        state.calls.append(path)
        if path == "/webhook_verification_key/get":
            assert set(body) == {"key_id"}
            if state.unavailable:
                raise ProviderError("synthetic-provider-message")
            return {"key": state.key}
        if path == "/transactions/sync":
            state.cursors.append(body.get("cursor"))
            if state.error:
                raise ProviderError("synthetic-provider-message", code=state.error)
            return {
                "added": [{
                    "transaction_id": "txn", "account_id": "ca", "name": "Lunch",
                    "amount": 25, "date": "2026-10-12", "iso_currency_code": "CAD",
                }],
                "modified": [], "removed": [], "next_cursor": "cursor-1", "has_more": False,
                "transactions_update_status": "HISTORICAL_UPDATE_COMPLETE",
            }
        assert path == "/accounts/get"
        return {
            "item": {"item_id": "test-item"},
            "accounts": [{
                "account_id": "ca", "name": "Chequing", "subtype": "checking",
                "balances": {"current": 125, "iso_currency_code": "CAD"},
            }],
        }

    monkeypatch.setattr(hooks.PlaidProvider, "_post", post)
    yield state
    hooks._keys.clear()
    hooks._lookups.clear()
    hooks._deliveries.clear()


async def test_signed_delivery_reconciles_from_cursor_and_revocation_is_terminal(client, bank):
    raw = notice()
    headers = signed(bank, raw)
    for _ in range(2):
        response = await client.post(URL, content=raw, headers=headers)
        assert response.status_code == 204
    assert bank.cursors == [None]
    # Distinct signatures for identical payloads are legitimate. The sync
    # service must resume its cursor and avoid duplicating a posted purchase.
    assert (await client.post(URL, content=raw, headers=signed(bank, raw))).status_code == 204
    assert bank.cursors == [None, "cursor-1"]
    assert bank.calls.count("/webhook_verification_key/get") == 1
    async with bank.session() as db:
        txn = (await db.scalars(select(Transaction))).one()
        assert txn.amount == -25 and txn.currency == "CAD"
        assert (await db.get(BankConnection, bank.connection_id)).status == "active"

    for code in ("USER_PERMISSION_REVOKED", "USER_PERMISSION_REVOKED", "LOGIN_REPAIRED"):
        raw = notice(code)
        assert (await client.post(URL, content=raw, headers=signed(bank, raw))).status_code == 204
    assert bank.cursors == [None, "cursor-1"]
    async with bank.session() as db:
        row = await db.get(BankConnection, bank.connection_id)
        assert row.status == "disconnected" and not row.plaid_cursor
        assert not decrypt_secret(row.login_id_encrypted)
        assert not (await db.scalars(select(Account))).one().balance_verified
        assert (await db.scalars(select(Transaction))).one().id == txn.id


async def test_item_warnings_and_late_error_reconcile_with_current_state(client, bank, caplog):
    for code, error, age, expected in (
        ("ERROR", "ITEM_LOGIN_REQUIRED", 0, "reauth"),
        ("LOGIN_REPAIRED", None, 0, "active"),
        ("ERROR", None, 30, "active"),
        ("PENDING_DISCONNECT", None, 0, "reauth"),
        ("PENDING_DISCONNECT", None, 30, "reauth"),
        ("LOGIN_REPAIRED", None, 0, "active"),
        ("PENDING_DISCONNECT", None, 30, "active"),
        ("PENDING_EXPIRATION", None, 0, "reauth"),
    ):
        bank.error = error
        raw = notice(code, error={"error_code": "ITEM_LOGIN_REQUIRED"})
        headers = signed(bank, raw, iat=int(time.time()) - age)
        assert (await client.post(URL, content=raw, headers=headers)).status_code == 204
        async with bank.session() as db:
            assert (await db.get(BankConnection, bank.connection_id)).status == expected
    assert "synthetic-provider-message" not in caplog.text
    assert "test-item" not in caplog.text


@pytest.mark.parametrize("code, expected", [
    ("USER_PERMISSION_REVOKED", "disconnected"), ("SYNC_UPDATES_AVAILABLE", "active"),
])
async def test_retry_after_database_outage(client, bank, monkeypatch, code, expected):
    raw = notice(code)
    headers = signed(bank, raw)

    def unavailable():
        raise RuntimeError("synthetic-database-message")

    with monkeypatch.context() as patch:
        patch.setattr(hooks, "get_session_factory", unavailable)
        result = await client.post(URL, content=raw, headers=headers)
        assert result.status_code == 503 and "synthetic-database-message" not in result.text
    assert (await client.post(URL, content=raw, headers=headers)).status_code == 204
    async with bank.session() as db:
        assert (await db.get(BankConnection, bank.connection_id)).status == expected


async def test_signed_unrelated_or_malformed_deliveries_do_no_work(client, bank):
    for raw, status in (
        (notice(item_id="unknown"), 204),
        (notice("DEFAULT_UPDATE", webhook_type="TRANSACTIONS"), 204),
        (notice("WEBHOOK_UPDATE_ACKNOWLEDGED"), 204),
        (notice(environment="production"), 400),
        (notice(item_id=None), 400),
        (b"not-json", 400),
        (b"[]", 400),
    ):
        assert (await client.post(URL, content=raw, headers=signed(bank, raw))).status_code == status
    assert bank.calls == ["/webhook_verification_key/get"]


async def test_authentication_checks_original_bytes_signature_age_and_size(client, bank):
    raw = notice()
    other = ec.generate_private_key(ec.SECP256R1())
    for headers in (
        {}, {"Plaid-Verification": "malformed"},
        {"Plaid-Verification": jwt.encode({}, "synthetic", algorithm="HS256", headers={"kid": "test-key"})},
        signed(bank, raw, kid="invalid kid"),
    ):
        assert (await client.post(URL, content=raw, headers=headers)).status_code == 401
    large = b"x" * (hooks._MAX_BODY + 1)
    assert (await client.post(URL, content=large, headers=signed(bank, large))).status_code == 413
    assert bank.calls == []
    for headers in (
        signed(bank, raw + b" "),
        signed(bank, raw, issuer=other),
        signed(bank, raw, iat=int(time.time()) - 301),
        signed(bank, raw, iat=int(time.time()) + 60),
        signed(bank, raw, iat=None),
        signed(bank, raw, request_body_sha256=None),
    ):
        assert (await client.post(URL, content=raw, headers=headers)).status_code == 401
    assert bank.calls == ["/webhook_verification_key/get"]


async def test_key_rotation_and_bounded_lookups(client, bank):
    raw = notice()
    bank.unavailable = True
    result = await client.post(URL, content=raw, headers=signed(bank, raw))
    assert result.status_code == 503 and "synthetic-provider-message" not in result.text
    bank.unavailable = False
    bank.key["expired_at"] = int(time.time()) - 1
    assert (await client.post(URL, content=raw, headers=signed(bank, raw))).status_code == 401
    bank.key["expired_at"] = None
    for i in range(hooks._MAX_LOOKUPS_PER_MINUTE):
        result = await client.post(URL, content=raw, headers=signed(bank, raw, kid=f"unknown-{i}"))
        assert result.status_code in {401, 429}
    assert result.status_code == 429
    assert bank.calls == ["/webhook_verification_key/get"] * hooks._MAX_LOOKUPS_PER_MINUTE
