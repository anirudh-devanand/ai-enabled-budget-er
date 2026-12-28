"""One-use Google Identity Services popup challenges for Woney web."""

import asyncio
import secrets
from datetime import UTC, datetime, timedelta

import jwt
from fastapi import HTTPException, Request
from sqlalchemy import delete
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.models import GoogleLoginNonce
from app.core.config import get_settings
from app.core.security import hash_refresh_token

# PyJWT caches Google's rotating key set. The signer and endpoint are fixed
# here and never taken from the incoming credential or request.
_google_keys = jwt.PyJWKClient("https://www.googleapis.com/oauth2/v3/certs", timeout=5)


def popup_context(request: Request) -> tuple[str, str]:
    settings = get_settings()
    origin = request.headers.get("origin")
    if not origin or origin not in settings.cors_origin_list():
        raise HTTPException(403, "Use the Woney website to sign in.")
    client_id = settings.google_identity_client_id
    if not client_id or settings.google_oauth_configured:
        raise HTTPException(503, "Start Google sign-in again from Woney.")
    return origin, client_id


def _digest(origin: str, nonce: str) -> str:
    return hash_refresh_token(origin + "|" + nonce)


async def issue_nonce(request: Request, db: AsyncSession) -> str:
    origin, _ = popup_context(request)
    now = datetime.now(UTC)
    nonce = secrets.token_urlsafe(32)
    await db.execute(delete(GoogleLoginNonce).where(GoogleLoginNonce.expires_at <= now))
    db.add(GoogleLoginNonce(nonce_hash=_digest(origin, nonce), expires_at=now + timedelta(minutes=10)))
    await db.commit()
    return nonce


async def verify_credential(request: Request, db: AsyncSession, credential: str) -> dict:
    origin, client_id = popup_context(request)
    if request.headers.get("content-type", "").split(";")[0].strip().lower() != "application/json":
        raise HTTPException(415, "Use a JSON request for Google sign-in.")
    invalid = HTTPException(401, "Could not verify Google sign-in. Start again.")
    try:
        # The JavaScript callback posts only to Woney. No provider POST or
        # browser cookies participate in this challenge.
        header = jwt.get_unverified_header(credential)
        if header.get("alg") != "RS256" or not isinstance(header.get("kid"), str):
            raise invalid
        signing_key = await asyncio.to_thread(_google_keys.get_signing_key_from_jwt, credential)
        claims = jwt.decode(
            credential,
            signing_key.key,
            algorithms=["RS256"],
            audience=client_id,
            issuer=["https://accounts.google.com", "accounts.google.com"],
            options={
                "require": ["exp", "iat", "iss", "sub", "aud", "nonce", "email"],
                "strict_aud": True,
            },
        )
    except jwt.PyJWKClientConnectionError:
        raise HTTPException(503, "Google sign-in is temporarily unavailable.") from None
    except (jwt.PyJWTError, ValueError, TypeError):
        raise invalid from None
    if (
        claims.get("azp", client_id) != client_id
        or claims.get("email_verified") is not True
        or not isinstance(claims["email"], str) or "@" not in claims["email"]
        or len(claims["email"]) > 320
        or not isinstance(claims["nonce"], str) or len(claims["nonce"]) != 43
        or not isinstance(claims["sub"], str) or not 1 <= len(claims["sub"]) <= 255
    ):
        raise invalid
    # A replay must fail even when requests hit different workers, and even
    # when the subsequent email delivery fails. Never extend this nonce.
    consumed = await db.scalar(
        delete(GoogleLoginNonce).where(
            GoogleLoginNonce.nonce_hash == _digest(origin, claims["nonce"]),
            GoogleLoginNonce.expires_at > datetime.now(UTC),
        ).returning(GoogleLoginNonce.nonce_hash)
    )
    if consumed is None:
        raise invalid
    await db.commit()
    return claims
