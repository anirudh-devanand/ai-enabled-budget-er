import json
import secrets
import uuid
from datetime import UTC, datetime, timedelta

import pyotp
from fastapi import HTTPException, status
from sqlalchemy import select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.auth.models import AuthSession, MfaLoginChallenge
from app.auth.schemas import MfaChallengeResponse, TokenPair
from app.core.config import get_settings
from app.core.security import (
    create_access_token,
    create_mfa_challenge_token,
    decode_mfa_challenge,
    decrypt_secret,
    encrypt_secret,
    generate_refresh_token,
    hash_refresh_token,
)
from app.users.models import User

RECOVERY_CODE_COUNT = 10
EMAIL_OTP_MAX_ATTEMPTS = 5


def authenticator_enabled(user: User) -> bool:
    """True once TOTP has been activated (recovery codes issued)."""
    return bool(user.mfa_secret and user.mfa_recovery_hashes)


def mfa_challenge_ttl_seconds() -> int:
    """Login MFA window for JWT challenge + email OTP (aligned)."""
    settings = get_settings()
    return max(60, int(settings.mfa_challenge_minutes) * 60)


def _generate_email_otp() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


async def issue_login_mfa_challenge(
    db: AsyncSession, user: User
) -> MfaChallengeResponse:
    """Create email OTP (primary) + JWT challenge. Authenticator is secondary if enrolled."""
    from app.account.email import email_configured, send_login_mfa_code

    now = datetime.now(UTC)
    ttl = mfa_challenge_ttl_seconds()
    await db.execute(
        update(MfaLoginChallenge).where(
            MfaLoginChallenge.user_id == user.id,
            MfaLoginChallenge.consumed_at.is_(None),
        ).values(consumed_at=now)
    )

    plain = _generate_email_otp()
    expires_at = now + timedelta(seconds=ttl)
    challenge = MfaLoginChallenge(
        user_id=user.id, code_hash=hash_refresh_token(plain), expires_at=expires_at
    )
    db.add(challenge)
    await db.commit()

    emailed = False
    if email_configured():
        emailed = await send_login_mfa_code(user.email, plain)

    totp_ok = authenticator_enabled(user)
    dev_code: str | None = None
    if emailed:
        primary = "email"
        message = "We sent a 6-digit code to your email."
    elif totp_ok:
        primary = "totp"
        message = "Enter the code from your authenticator app (or a recovery code)."
    elif get_settings().env in {"development", "test"}:
        primary = "inline"
        message = "Use this development code to finish signing in."
        dev_code = plain
    else:
        challenge.consumed_at = datetime.now(UTC)
        await db.commit()
        raise HTTPException(
            status.HTTP_503_SERVICE_UNAVAILABLE,
            "We couldn't send a sign-in code. Try signing in again in a few minutes.",
        )

    return MfaChallengeResponse(
        challenge_token=create_mfa_challenge_token(
            user.id, challenge_id=challenge.id, expires_at=expires_at
        ),
        primary_method=primary,
        totp_available=totp_ok,
        message=message,
        expires_in_seconds=ttl,
        dev_code=dev_code,
    )


async def open_login_challenge(
    db: AsyncSession, token: str
) -> tuple[User, MfaLoginChallenge] | None:
    """Lock the matching challenge until verification or resend completes."""
    ids = decode_mfa_challenge(token)
    if ids is None:
        return None
    user_id, challenge_id = ids
    result = await db.execute(
        select(User, MfaLoginChallenge)
        .join(MfaLoginChallenge, MfaLoginChallenge.user_id == User.id)
        .where(
            User.id == user_id,
            User.mfa_enabled.is_(True),
            MfaLoginChallenge.id == challenge_id,
            MfaLoginChallenge.consumed_at.is_(None),
            MfaLoginChallenge.expires_at > datetime.now(UTC),
        )
        .with_for_update()
    )
    row = result.one_or_none()
    return (row[0], row[1]) if row else None


async def verify_login_mfa(
    db: AsyncSession, user: User, challenge: MfaLoginChallenge, code: str
) -> bool:
    """Complete one challenge using email, an enrolled authenticator or recovery."""
    cleaned = code.strip()
    if challenge.attempt_count >= EMAIL_OTP_MAX_ATTEMPTS:
        return False
    challenge.attempt_count += 1
    verified = (
        len(cleaned) == 6 and cleaned.isdigit()
        and secrets.compare_digest(challenge.code_hash, hash_refresh_token(cleaned))
    )
    if not verified and authenticator_enabled(user):
        verified = verify_mfa_code(user, cleaned)
    if verified:
        challenge.consumed_at = datetime.now(UTC)
    await db.commit()
    return verified


async def issue_token_pair(
    db: AsyncSession, user_id: uuid.UUID, user_agent: str | None = None
) -> TokenPair:
    settings = get_settings()
    refresh_token = generate_refresh_token()
    session = AuthSession(
        user_id=user_id,
        refresh_token_hash=hash_refresh_token(refresh_token),
        user_agent=user_agent[:255] if user_agent else None,
        expires_at=datetime.now(UTC) + timedelta(days=settings.refresh_token_days),
    )
    db.add(session)
    await db.commit()
    return TokenPair(access_token=create_access_token(user_id), refresh_token=refresh_token)


async def _find_active_session(db: AsyncSession, refresh_token: str) -> AuthSession | None:
    result = await db.execute(
        select(AuthSession).where(
            AuthSession.refresh_token_hash == hash_refresh_token(refresh_token)
        ).with_for_update()
    )
    session = result.scalar_one_or_none()
    if session is None or session.revoked_at is not None:
        return None
    expires_at = session.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=UTC)
    if expires_at < datetime.now(UTC):
        return None
    return session


async def rotate_refresh_token(
    db: AsyncSession, refresh_token: str, user_agent: str | None = None
) -> TokenPair | None:
    session = await _find_active_session(db, refresh_token)
    if session is None:
        return None
    session.revoked_at = datetime.now(UTC)
    await db.flush()
    return await issue_token_pair(db, session.user_id, user_agent)


async def active_session_user_id(
    db: AsyncSession, refresh_token: str
) -> uuid.UUID | None:
    session = await _find_active_session(db, refresh_token)
    return session.user_id if session else None


async def revoke_session(db: AsyncSession, refresh_token: str) -> bool:
    session = await _find_active_session(db, refresh_token)
    if session is None:
        return False
    session.revoked_at = datetime.now(UTC)
    await db.commit()
    return True


async def revoke_all_sessions(db: AsyncSession, user_id: uuid.UUID) -> int:
    result = await db.execute(
        update(AuthSession)
        .where(AuthSession.user_id == user_id, AuthSession.revoked_at.is_(None))
        .values(revoked_at=datetime.now(UTC))
    )
    await db.commit()
    return result.rowcount or 0


def build_mfa_enrollment(user: User) -> tuple[str, str, str]:
    """Returns (plain_secret, encrypted_secret, otpauth_uri)."""
    secret = pyotp.random_base32()
    uri = pyotp.totp.TOTP(secret).provisioning_uri(name=user.email, issuer_name="Woney")
    return secret, encrypt_secret(secret), uri


def verify_totp(user: User, code: str) -> bool:
    if not user.mfa_secret:
        return False
    secret = decrypt_secret(user.mfa_secret)
    return pyotp.TOTP(secret).verify(code, valid_window=1)


def _normalize_recovery_code(code: str) -> str:
    return code.strip().upper().replace("-", "").replace(" ", "")


def generate_recovery_codes() -> tuple[list[str], str]:
    """Returns (plain codes shown once, JSON list of sha256 hashes)."""
    codes = [
        f"{secrets.token_hex(4).upper()}-{secrets.token_hex(4).upper()}"
        for _ in range(RECOVERY_CODE_COUNT)
    ]
    hashes = [hash_refresh_token(_normalize_recovery_code(c)) for c in codes]
    return codes, json.dumps(hashes)


def consume_recovery_code(user: User, code: str) -> bool:
    """Validate a one-time recovery code and remove its hash. Mutates user."""
    if not user.mfa_recovery_hashes:
        return False
    try:
        hashes: list[str] = json.loads(user.mfa_recovery_hashes)
    except json.JSONDecodeError:
        return False
    digest = hash_refresh_token(_normalize_recovery_code(code))
    if digest not in hashes:
        return False
    hashes.remove(digest)
    user.mfa_recovery_hashes = json.dumps(hashes)
    return True


def verify_mfa_code(user: User, code: str) -> bool:
    """Accept TOTP or a one-time recovery code (recovery mutates user)."""
    cleaned = code.strip()
    if len(cleaned) <= 8 and cleaned.isdigit():
        return verify_totp(user, cleaned)
    return consume_recovery_code(user, cleaned)
