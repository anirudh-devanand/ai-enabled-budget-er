"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { isMfaChallenge } from "@woney/api-client";
import { AuthBrand } from "@/components/AuthBrand";
import { FadeIn } from "@/components/MotionEnter";
import { consumeSignIn } from "@/components/SsoButtons";
import { WoneyLoader } from "@/components/WoneyLoader";
import { api } from "@/lib/api";
import { afterSignIn } from "@/lib/afterSignIn";
import { kickoffBankSync } from "@/lib/bankSync";
import { authErrorMessage, getApiStatus } from "@/lib/errors";
import { mfaChallengeHref } from "@/lib/mfaChallenge";

async function callbackParams() {
  const params = new URLSearchParams(window.location.search);
  // Discard provider query parameters from browser history right away.
  window.history.replaceState(window.history.state, "", window.location.pathname);
  if (params.get("apple") !== "1") return params;

  const response = await fetch("/login/oauth/callback", {
    method: "POST",
    headers: { "X-Woney-Apple": "consume" },
    cache: "no-store",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("Sign-in expired.");
  return new URLSearchParams(await response.text());
}

export default function OAuthCallbackPage() {
  const router = useRouter();
  const started = useRef(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    (async () => {
      try {
        const params = await callbackParams();
        const state = params.get("state");
        const pending = consumeSignIn(state);
        if (!pending) {
          setError("This sign-in has expired. Start again in this tab.");
          return;
        }
        const code = params.get("code");
        const reason = params.get("error");
        if (!code || reason) {
          setError(reason === "access_denied" || reason === "user_cancelled_authorize"
            ? "You cancelled sign-in."
            : "Your sign-in could not be completed. Try again.");
          return;
        }
        const result = await api.loginWithOAuthCode(
          pending.provider, code, pending.redirect, pending.intent, state,
        );
        if (pending.mobile && !isMfaChallenge(result)) {
          await api.logout();
          setError("Sign-in requires verification. Return to the app and start again.");
          return;
        }
        if (isMfaChallenge(result)) {
          router.replace(mfaChallengeHref(result, pending.intent === "signup", pending.mobile));
          return;
        }
        kickoffBankSync();
        router.replace(afterSignIn());
      } catch (err) {
        setError(getApiStatus(err) === 409
          ? "An account already exists. Use your original sign-in method."
          : authErrorMessage(err, "Sign-in failed. Please try again."));
      }
    })();
  }, [router]);

  if (error) {
    return (
      <main className="auth">
        <div className="auth-shell">
          <AuthBrand
            headline="Sign-in paused."
            lede="Return to sign in to choose another method or try again."
          />
          <section className="auth-panel">
            <FadeIn y={10} className="auth-card">
              <h1>Sign-in failed</h1>
              <p role="alert" className="sub auth-error-detail">{error}</p>
              <button
                type="button"
                className="btn btn-primary btn-block"
                onClick={() => router.push("/login")}
              >
                Back to sign in
              </button>
            </FadeIn>
          </section>
        </div>
      </main>
    );
  }

  return <WoneyLoader label="Signing you in…" />;
}
