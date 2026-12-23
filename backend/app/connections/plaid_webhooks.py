"""Plaid's public webhook endpoint. Only verified notifications can schedule work."""

import asyncio
import hashlib
import hmac
import json
import logging
import re
import time
import uuid
from collections import deque

import jwt
from fastapi import APIRouter, BackgroundTasks, HTTPException, Request, Response
from sqlalchemy import select

from app.connections import service
from app.connections.models import BankConnection
from app.connections.plaid import PlaidProvider
from app.connections.provider import ProviderError
from app.connections.router import CompositeBankProvider
from app.core.config import get_settings
from app.core.database import get_session_factory

router = APIRouter(prefix="/v1/connections/plaid", tags=["connections"])
logger = logging.getLogger(__name__)

_MAX_BODY = 64 * 1024
_MAX_AGE = 300
_MAX_LOOKUPS_PER_MINUTE = 10
_key_lock = asyncio.Lock()
_lookups: deque[float] = deque()
_keys: dict[tuple[str, str], tuple[float, jwt.PyJWK]] = {}
_deliveries: dict[bytes, None] = {}
_WARNINGS = {"PENDING_DISCONNECT", "PENDING_EXPIRATION"}
_ITEM_EVENTS = _WARNINGS | {
    "ERROR", "LOGIN_REPAIRED", "USER_PERMISSION_REVOKED", "USER_ACCOUNT_REVOKED",
}


async def _verification_key(environment: str, kid: str) -> jwt.PyJWK:
    # Never fetch URLs from the JWT. A kid is untrusted until verification, so
    # bound cache misses globally, independent of sender IP or supplied key ID.
    index = environment, kid
    cached = _keys.get(index)
    if cached and cached[0] > time.time():
        return cached[1]
    async with _key_lock:
        cached = _keys.get(index)
        if cached and cached[0] > time.time():
            return cached[1]
        now = time.monotonic()
        while _lookups and _lookups[0] <= now - 60:
            _lookups.popleft()
        if len(_lookups) >= _MAX_LOOKUPS_PER_MINUTE:
            raise HTTPException(429, "Webhook verification busy.")
        _lookups.append(now)
        response = await PlaidProvider()._post("/webhook_verification_key/get", {"key_id": kid})
        data = response.get("key")
        expected = {"kid": kid, "kty": "EC", "alg": "ES256", "crv": "P-256", "use": "sig"}
        if not isinstance(data, dict) or any(data.get(k) != v for k, v in expected.items()):
            raise jwt.InvalidKeyError()
        expires = data.get("expired_at")
        now = time.time()
        if expires is not None and (type(expires) is not int or expires <= now):
            raise jwt.InvalidKeyError()
        key = jwt.PyJWK.from_dict(data)
        if len(_keys) >= 16:
            _keys.pop(next(iter(_keys)))
        # Periodically recheck rotation even if Plaid supplied no expiration.
        _keys[index] = min(now + _MAX_AGE, expires or float("inf")), key
        return key


async def _verify(token: str, raw: bytes, environment: str) -> int:
    header = jwt.get_unverified_header(token)
    kid = header.get("kid")
    if (header.get("alg") != "ES256" or not isinstance(kid, str)
            or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", kid)):
        raise jwt.InvalidTokenError()
    jwk = await _verification_key(environment, kid)
    claims = jwt.decode(
        token, jwk.key, algorithms=["ES256"],
        options={"require": ["iat", "request_body_sha256"]},
    )
    issued = claims["iat"]
    digest = claims["request_body_sha256"]
    if type(issued) is not int or not 0 <= time.time() - issued <= _MAX_AGE:
        raise jwt.InvalidTokenError()
    if not isinstance(digest, str) or not hmac.compare_digest(hashlib.sha256(raw).hexdigest(), digest):
        raise jwt.InvalidTokenError()
    return issued


async def _dispatch(
    background: BackgroundTasks, delivery: bytes, environment: str, item_id: str, code: str, issued: int,
) -> None:
    if delivery in _deliveries:
        return
    async with get_session_factory()() as db:
        connection = await db.scalar(select(BankConnection).where(
            BankConnection.provider == "plaid",
            BankConnection.plaid_item_id == item_id,
            BankConnection.plaid_env == environment,
            BankConnection.status != "disconnected",
        ))
        if connection is None:
            return
        if code == "USER_PERMISSION_REVOKED":
            # Commit the revocation before acknowledging. No provider call is needed.
            await service.mark_plaid_disconnected(db, connection)
            return
        connection_id = connection.id

    # Suppress exact repeats without retaining any JWT. Distinct deliveries
    # can legitimately share an identical body, even for the same Item.
    if delivery not in _deliveries:
        if len(_deliveries) >= 1024:
            _deliveries.pop(next(iter(_deliveries)))
        _deliveries[delivery] = None
        background.add_task(_refresh, delivery, connection_id, code, issued)


async def _refresh(delivery: bytes, connection_id: uuid.UUID, code: str, issued: int) -> None:
    try:
        # Reconcile current state under the service's connection lock. A delayed
        # ERROR must never undo a repair or rewind a transaction cursor.
        async with get_session_factory()() as db:
            connection = await db.get(BankConnection, connection_id)
            if connection is None or connection.status == "disconnected":
                return
            options = {"plaid_warning_iat": issued} if code in _WARNINGS else {}
            await service.sync_connection(db, connection, CompositeBankProvider(), **options)
    except Exception:
        # Allow redelivery or a manual sync to resume from the committed cursor.
        _deliveries.pop(delivery, None)
        logger.warning("Plaid webhook sync incomplete. Refresh the bank connection to retry.")


@router.post("/webhook", status_code=204)
async def plaid_webhook(request: Request, background: BackgroundTasks) -> Response:
    headers = request.headers.getlist("plaid-verification")
    if len(headers) != 1 or not 0 < len(headers[0]) <= 4096:
        raise HTTPException(401, "Invalid webhook signature.")
    settings = get_settings()
    if not settings.plaid_configured:
        raise HTTPException(503, "Plaid is unavailable.")
    environment = settings.plaid_env
    raw = bytearray()
    try:
        async with asyncio.timeout(6):
            async for chunk in request.stream():
                if len(raw) + len(chunk) > _MAX_BODY:
                    raise HTTPException(413, "Webhook too large.")
                raw.extend(chunk)
            issued = await _verify(headers[0], bytes(raw), environment)
    except (jwt.PyJWTError, TypeError, ValueError, OverflowError, RecursionError):
        raise HTTPException(401, "Invalid webhook signature.") from None
    except (TimeoutError, ProviderError):
        raise HTTPException(503, "Webhook verification unavailable.") from None

    try:
        data = json.loads(raw)
    except (ValueError, RecursionError):
        raise HTTPException(400, "Malformed webhook.") from None
    if not isinstance(data, dict) or not all(
        isinstance(data.get(k), str) and data[k] for k in ("webhook_type", "webhook_code")
    ):
        raise HTTPException(400, "Malformed webhook.")
    kind, code = data["webhook_type"], data["webhook_code"]
    if not ((kind == "TRANSACTIONS" and code == "SYNC_UPDATES_AVAILABLE")
            or (kind == "ITEM" and code in _ITEM_EVENTS)):
        return Response(status_code=204)
    item_id = data.get("item_id")
    if not isinstance(item_id, str) or not item_id.strip() or len(item_id) > 256:
        raise HTTPException(400, "Malformed webhook.")
    if data.get("environment") != environment:
        raise HTTPException(400, "Unexpected webhook environment.")

    # Confirm the local Item exists before acknowledging, so a database outage
    # causes a retry. Stay inside Plaid's ten-second response deadline.
    delivery = hashlib.sha256(headers[0].encode()).digest()
    try:
        async with asyncio.timeout(2):
            await _dispatch(background, delivery, environment, item_id, code, issued)
    except Exception:
        raise HTTPException(503, "Webhook processing unavailable.") from None
    return Response(status_code=204)
