"""OAuth / SSO helpers (Google, Apple, Microsoft when configured)."""

from __future__ import annotations

import base64
import secrets
import time
from dataclasses import dataclass
from typing import Any
from urllib.parse import urlencode, urlparse

import httpx
import jwt
from fastapi import Request

from app.core.config import Settings


def origin_from_request(request: Request) -> str | None:
    """Browser Origin header, or scheme+host from Referer."""
    origin = (request.headers.get("origin") or "").strip().rstrip("/")
    if origin:
        return origin
    referer = (request.headers.get("referer") or "").strip()
    if not referer:
        return None
    parsed = urlparse(referer)
    if not parsed.scheme or not parsed.netloc:
        return None
    return f"{parsed.scheme}://{parsed.netloc}".rstrip("/")


def resolve_oauth_redirect_uri(settings: Settings, request: Request | None = None) -> str:
    """Prefer the caller's origin callback when that origin is CORS-allowed."""
    if request is not None:
        origin = origin_from_request(request)
        if origin and origin in settings.cors_origin_list():
            return f"{origin}/login/oauth/callback"
    return settings.oauth_redirect_uri


def is_allowed_oauth_redirect(settings: Settings, redirect_uri: str) -> bool:
    """True when redirect_uri is the configured default or a CORS origin callback."""
    cleaned = redirect_uri.strip()
    if cleaned == settings.oauth_redirect_uri:
        return True
    suffix = "/login/oauth/callback"
    if not cleaned.endswith(suffix):
        return False
    origin = cleaned[: -len(suffix)].rstrip("/")
    return origin in settings.cors_origin_list()


@dataclass
class OAuthProviderInfo:
    id: str
    name: str
    enabled: bool
    auth_url: str | None = None


def _b64url(raw: str) -> str:
    return base64.urlsafe_b64encode(raw.encode("utf-8")).decode("ascii").rstrip("=")


def _b64url_decode(raw: str) -> str | None:
    try:
        pad = "=" * (-len(raw) % 4)
        return base64.urlsafe_b64decode(raw + pad).decode("utf-8")
    except Exception:
        return None


def _state(provider: str, redirect_uri: str) -> str:
    """provider:nonce:b64(redirect_uri) — redirect must match token exchange exactly."""
    return f"{provider}:{secrets.token_urlsafe(16)}:{_b64url(redirect_uri)}"


def redirect_uri_from_state(state: str | None) -> str | None:
    """Extract the authorize redirect_uri embedded in OAuth state."""
    if not state or ":" not in state:
        return None
    parts = state.split(":", 2)
    if len(parts) < 3:
        return None
    return _b64url_decode(parts[2])


def configured_providers(settings: Settings, redirect_uri: str) -> list[OAuthProviderInfo]:
    providers: list[OAuthProviderInfo] = []

    google_enabled = settings.google_oauth_configured
    google_url = None
    if google_enabled:
        params = urlencode(
            {
                "client_id": settings.google_oauth_client_id,
                "redirect_uri": redirect_uri,
                "response_type": "code",
                "scope": "openid email profile",
                "access_type": "online",
                "prompt": "select_account",
                "state": _state("google", redirect_uri),
            }
        )
        google_url = f"https://accounts.google.com/o/oauth2/v2/auth?{params}"
    providers.append(
        OAuthProviderInfo(id="google", name="Google", enabled=google_enabled, auth_url=google_url)
    )

    # Apple only accepts a public HTTPS return URL and requires form_post
    # whenever user information (in this case email) is requested.
    redirect = urlparse(redirect_uri)
    apple_enabled = (
        settings.apple_oauth_configured
        and redirect.scheme == "https"
        and redirect.hostname not in {None, "localhost", "127.0.0.1", "::1"}
    )
    apple_url = None
    if apple_enabled:
        params = urlencode(
            {
                "client_id": settings.apple_oauth_client_id,
                "redirect_uri": redirect_uri,
                "response_type": "code",
                "response_mode": "form_post",
                "scope": "email",
                "state": _state("apple", redirect_uri),
            }
        )
        apple_url = f"https://appleid.apple.com/auth/authorize?{params}"
    providers.append(
        OAuthProviderInfo(id="apple", name="Apple", enabled=apple_enabled, auth_url=apple_url)
    )

    ms_enabled = settings.microsoft_oauth_configured
    ms_url = None
    if ms_enabled:
        params = urlencode(
            {
                "client_id": settings.microsoft_oauth_client_id,
                "redirect_uri": redirect_uri,
                "response_type": "code",
                "response_mode": "query",
                "scope": "openid email profile User.Read",
                "state": _state("microsoft", redirect_uri),
            }
        )
        ms_url = f"https://login.microsoftonline.com/common/oauth2/v2.0/authorize?{params}"
    providers.append(
        OAuthProviderInfo(id="microsoft", name="Microsoft", enabled=ms_enabled, auth_url=ms_url)
    )
    return providers


async def exchange_google_code(settings: Settings, code: str, redirect_uri: str) -> dict[str, Any]:
    if not settings.google_oauth_configured:
        raise RuntimeError("Google OAuth is not configured")
    async with httpx.AsyncClient(timeout=20) as client:
        token_resp = await client.post(
            "https://oauth2.googleapis.com/token",
            data={
                "code": code,
                "client_id": settings.google_oauth_client_id,
                "client_secret": settings.google_oauth_client_secret,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            },
        )
        token_resp.raise_for_status()
        tokens = token_resp.json()
        user_resp = await client.get(
            "https://openidconnect.googleapis.com/v1/userinfo",
            headers={"Authorization": f"Bearer {tokens['access_token']}"},
        )
        user_resp.raise_for_status()
        profile = user_resp.json()
        if profile.get("email_verified") is not True:
            raise RuntimeError("Google email confirmation required")
        return profile


def _apple_client_secret(settings: Settings) -> str:
    """Apple requires a short-lived ES256 JWT as the OAuth client_secret."""
    if not settings.apple_oauth_configured:
        raise RuntimeError("Apple OAuth is not configured")
    now = int(time.time())
    headers = {"kid": settings.apple_oauth_key_id, "alg": "ES256"}
    payload = {
        "iss": settings.apple_oauth_team_id,
        "iat": now,
        "exp": now + 60 * 50,
        "aud": "https://appleid.apple.com",
        "sub": settings.apple_oauth_client_id,
    }
    return jwt.encode(
        payload,
        settings.apple_oauth_private_key,
        algorithm="ES256",
        headers=headers,
    )


async def exchange_apple_code(settings: Settings, code: str, redirect_uri: str) -> dict[str, Any]:
    if not settings.apple_oauth_configured:
        raise RuntimeError("Apple OAuth is not configured")
    client_secret = _apple_client_secret(settings)
    async with httpx.AsyncClient(timeout=20) as client:
        token_resp = await client.post(
            "https://appleid.apple.com/auth/token",
            data={
                "code": code,
                "client_id": settings.apple_oauth_client_id,
                "client_secret": client_secret,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            },
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        token_resp.raise_for_status()
        id_token = token_resp.json()["id_token"]
        kid = jwt.get_unverified_header(id_token).get("kid")
        if not kid:
            raise RuntimeError("Apple signing key is missing")
        keys = await client.get("https://appleid.apple.com/auth/keys")
        keys.raise_for_status()
        key = jwt.PyJWKSet.from_dict(keys.json())[kid]
        claims = jwt.decode(
            id_token, key.key, algorithms=["RS256"],
            audience=settings.apple_oauth_client_id,
            issuer="https://appleid.apple.com",
            options={"require": ["exp", "iat", "sub", "iss", "aud"]},
        )
    email = (claims.get("email") or "").lower()
    if email and claims.get("email_verified") not in (True, "true"):
        raise RuntimeError("Apple email confirmation required")
    # A returning user can be resolved by Apple subject alone. Do not
    # fabricate a relay address, which could never receive a login code.
    return {"sub": claims["sub"], "email": email, "name": email.split("@")[0]}


async def exchange_microsoft_code(settings: Settings, code: str, redirect_uri: str) -> dict[str, Any]:
    if not settings.microsoft_oauth_configured:
        raise RuntimeError("Microsoft OAuth is not configured")
    async with httpx.AsyncClient(timeout=20) as client:
        token_resp = await client.post(
            "https://login.microsoftonline.com/common/oauth2/v2.0/token",
            data={
                "code": code,
                "client_id": settings.microsoft_oauth_client_id,
                "client_secret": settings.microsoft_oauth_client_secret,
                "redirect_uri": redirect_uri,
                "grant_type": "authorization_code",
            },
        )
        token_resp.raise_for_status()
        access = token_resp.json()["access_token"]
        # Graph is authoritative for the signed-in user's profile. If it
        # cannot answer, let the user retry instead of inferring an identity.
        user_resp = await client.get(
            "https://graph.microsoft.com/v1.0/me",
            headers={"Authorization": f"Bearer {access}"},
        )
        user_resp.raise_for_status()
        profile = user_resp.json()
        email = (profile.get("mail") or profile.get("userPrincipalName") or "").lower()
        return {
            "sub": profile.get("id"),
            "email": email,
            "name": profile.get("displayName") or email.split("@")[0],
        }
