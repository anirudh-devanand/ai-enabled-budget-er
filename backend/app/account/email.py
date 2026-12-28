"""Optional transactional email via Resend (deletion OTPs, password reset)."""

from __future__ import annotations

import logging
from email.utils import parseaddr

import httpx

from app.core.config import get_settings

logger = logging.getLogger(__name__)


def email_configured() -> bool:
    s = get_settings()
    return bool(s.resend_api_key and s.email_from)


def public_email_available() -> bool:
    """A Resend test sender only delivers to the owner's address."""
    if not email_configured():
        return False
    address = parseaddr(get_settings().email_from or "")[1]
    local, sep, domain = address.rpartition("@")
    domain = domain.lower().rstrip(".")
    return bool(
        local and sep and "." in domain and not any(c.isspace() for c in address)
        and domain != "resend.dev" and not domain.endswith(".resend.dev")
    )


async def _send_resend(to_email: str, subject: str, text: str) -> bool:
    settings = get_settings()
    if not settings.resend_api_key or not settings.email_from:
        return False

    payload = {
        "from": settings.email_from,
        "to": [to_email],
        "subject": subject,
        "text": text,
    }
    try:
        async with httpx.AsyncClient(timeout=15.0) as client:
            resp = await client.post(
                "https://api.resend.com/emails",
                headers={
                    "Authorization": f"Bearer {settings.resend_api_key}",
                    "Content-Type": "application/json",
                },
                json=payload,
            )
        if not resp.is_success:
            # Do not log full provider body (may echo recipient / message content).
            logger.warning("Resend email failed: status=%s", resp.status_code)
            return False
        return True
    except Exception:
        logger.warning("Resend email request failed")
        return False


async def send_deletion_code(to_email: str, code: str) -> bool:
    """Send a one-time deletion code. Returns True if accepted by the provider."""
    return await _send_resend(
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
    return await _send_resend(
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
    minutes = max(1, get_settings().mfa_challenge_minutes)
    duration = "1 minute" if minutes == 1 else f"{minutes} minutes"
    """Send a one-time sign-in code. Returns True if accepted by the provider."""
    return await _send_resend(
        to_email,
        "Your Woney sign-in code",
        (
            f"Your Woney sign-in code is: {code}\n\n"
            f"It expires in {duration}. If you did not try to sign in, ignore this email "
            "and secure your account."
        ),
    )
