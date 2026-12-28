import type { MfaChallengeResponse } from "@woney/api-client";

export const MFA_CHALLENGE_KEY = "woney.mfa_challenge";

/** Matches backend `mfa_challenge_minutes` default (5). */
export const MFA_CHALLENGE_TTL_FALLBACK_SECONDS = 300;

export const MFA_TIMEOUT_MESSAGE =
  "Verification timed out. Sign in again to get a new code.";

export function storeMfaChallenge(result: MfaChallengeResponse) {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(MFA_CHALLENGE_KEY, JSON.stringify(result));
  } catch {
    /* The handoff checks that storage succeeded. */
  }
}

export function readMfaChallenge(): (MfaChallengeResponse & { offerSetup?: boolean; mobile?: boolean }) | null {
  if (typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(MFA_CHALLENGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as MfaChallengeResponse;
    return parsed?.challenge_token ? parsed : null;
  } catch {
    return null;
  }
}

export function clearMfaChallenge() {
  if (typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.removeItem(MFA_CHALLENGE_KEY);
  } catch {
    /* ignore */
  }
}

/** Keep the temporary challenge inside this tab, out of browser history. */
export function mfaChallengeHref(result: MfaChallengeResponse, offerSetup = false, mobile = false): string {
  const pending = { ...result, offerSetup, mobile };
  storeMfaChallenge(pending);
  return readMfaChallenge()?.challenge_token === result.challenge_token
    ? (mobile ? "/login/pair" : "/login/mfa")
    : loginWithMfaTimeoutHref("Enable browser storage and sign in again.");
}

export function loginWithMfaTimeoutHref(message = MFA_TIMEOUT_MESSAGE): string {
  return `/login?error=${encodeURIComponent(message)}`;
}

/** Read JWT `exp` (ms) without verifying — UX timer only; server still validates. */
export function mfaChallengeExpiresAtMs(challengeToken: string): number | null {
  try {
    const parts = challengeToken.split(".");
    if (parts.length < 2 || !parts[1]) return null;
    const json = atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"));
    const payload = JSON.parse(json) as { exp?: unknown };
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
    return payload.exp * 1000;
  } catch {
    return null;
  }
}

/**
 * Absolute expiry for the MFA page timer.
 * Prefer JWT exp; else expires_in_seconds from now.
 */
export function resolveMfaExpiresAtMs(
  challenge: Pick<MfaChallengeResponse, "challenge_token" | "expires_in_seconds">,
  nowMs = Date.now(),
): number {
  const fromJwt = mfaChallengeExpiresAtMs(challenge.challenge_token);
  if (fromJwt != null) return fromJwt;
  const ttl =
    typeof challenge.expires_in_seconds === "number" && challenge.expires_in_seconds > 0
      ? challenge.expires_in_seconds
      : MFA_CHALLENGE_TTL_FALLBACK_SECONDS;
  return nowMs + ttl * 1000;
}

export function isMfaChallengeExpiredError(message: string | null | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return (
    lower.includes("timed out") ||
    lower.includes("expired challenge") ||
    (lower.includes("expired") && lower.includes("sign in again"))
  );
}
