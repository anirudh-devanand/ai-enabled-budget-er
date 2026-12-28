"""Transactional email delivery through exactly one configured HTTPS provider."""

from __future__ import annotations

import asyncio
import logging

import httpx
from email_validator import EmailNotValidError, ValidatedEmail, validate_email

from app.core.config import get_settings

logger = logging.getLogger(__name__)


def _sender() -> ValidatedEmail | None:
    settings = get_settings()
    if settings.email_provider == "brevo":
        key, sender = settings.brevo_api_key, settings.brevo_email_from
    elif settings.email_provider == "resend":
        key, sender = settings.resend_api_key, settings.email_from
    else:
        return None
    if not key or not key.isascii() or not all("!" <= c <= "~" for c in key):
        return None
    if not sender or not sender.isprintable():
        return None
    try:
        address = validate_email(sender, allow_display_name=True, check_deliverability=False)
    except EmailNotValidError:
        return None
    if settings.email_provider == "brevo" and _test_domain(address.domain):
        return None
    return address


def _test_domain(domain: str) -> bool:
    return domain == "resend.dev" or domain.endswith(".resend.dev")


def email_configured() -> bool:
    return _sender() is not None


def public_email_available() -> bool:
    """Check configuration, not delivery. The private signup gate is separate."""
    sender = _sender()
    return sender is not None and not _test_domain(sender.domain)


async def _send(to_email: str, subject: str, text: str) -> bool:
    settings = get_settings()
    sender = _sender()
    if sender is None:
        return False
    try:
        recipient = validate_email(to_email, check_deliverability=False).normalized
    except EmailNotValidError:
        return False

    headers = {"Accept": "application/json"}
    if settings.email_provider == "brevo":
        url = "https://api.brevo.com/v3/smtp/email"
        headers["api-key"] = settings.brevo_api_key
        payload = {
            "sender": {"name": sender.display_name or "Woney", "email": sender.normalized},
            "to": [{"email": recipient, "contactPixelTrackingConsent": False}],
            "subject": subject,
            "textContent": text,
        }
    else:
        url = "https://api.resend.com/emails"
        headers["Authorization"] = f"Bearer {settings.resend_api_key}"
        payload = {
            "from": settings.email_from,
            "to": [recipient],
            "subject": subject,
            "text": text,
        }
    # A timeout can mean delivery was accepted. Never retry or switch providers.
    try:
        async with asyncio.timeout(15), httpx.AsyncClient(
            timeout=12.0, follow_redirects=False, trust_env=False,
        ) as client:
            resp = await client.post(url, headers=headers, json=payload)
        if settings.email_provider == "brevo":
            result = resp.json() if resp.status_code == 201 else None
            message_id = result.get("messageId") if isinstance(result, dict) else None
            if isinstance(message_id, str) and message_id.strip():
                return True
        elif resp.is_success:
            return True
        logger.warning("Transactional email rejected by %s (HTTP %d)", settings.email_provider, resp.status_code)
    except (TimeoutError, httpx.HTTPError, ValueError):
        # Both the response and exception can contain private message contents.
        logger.warning("Transactional email request failed for %s", settings.email_provider)
    return False


async def send_deletion_code(to_email: str, code: str) -> bool:
    """Send a one-time deletion code. Returns True if accepted by the provider."""
    return await _send(
        to_email,
        "Your Woney account deletion code",
        (
            f"Your account deletion confirmation code is: {code}\n\n"
            "It expires in 10 minutes. If you did not request this, ignore this email "
            "and secure your account."
        ),
    )


async def send_password_reset_link(to_email: str, reset_url: str) -> bool:
    """Send a password reset link. Returns True if accepted by the provider."""
    return await _send(
        to_email,
        "Reset your Woney password",
        (
            "We received a request to reset your Woney password.\n\n"
            f"Open this link to choose a new password (expires in 1 hour):\n{reset_url}\n\n"
            "If you did not request this, you can ignore this email — your password "
            "will stay the same."
        ),
    )


async def send_login_mfa_code(to_email: str, code: str) -> bool:
    """Send a one-time sign-in code. Returns True if accepted by the provider."""
    minutes = max(1, get_settings().mfa_challenge_minutes)
    duration = "1 minute" if minutes == 1 else f"{minutes} minutes"
    return await _send(
        to_email,
        "Your Woney sign-in code",
        (
            f"Your Woney sign-in code is: {code}\n\n"
            f"It expires in {duration}. If you did not try to sign in, ignore this email "
            "and secure your account."
        ),
    )
