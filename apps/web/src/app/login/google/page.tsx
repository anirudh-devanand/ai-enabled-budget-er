"use client";

import { useEffect, useRef, useState } from "react";
import { isMfaChallenge } from "@woney/api-client";
import { AuthBrand } from "@/components/AuthBrand";
import { FadeIn } from "@/components/MotionEnter";
import { api } from "@/lib/api";
import { authErrorMessage, getApiStatus } from "@/lib/errors";
import { mfaChallengeHref } from "@/lib/mfaChallenge";

type Identity = {
  initialize: (config: {
    client_id: string; nonce: string; ux_mode: "popup";
    callback: (response: { credential?: string }) => void;
  }) => void;
  renderButton: (target: HTMLElement, config: {
    type: "standard"; shape: "pill"; text: "continue_with"; size: "large"; width: number;
  }) => void;
};

// This document is loaded by full navigation so the GIS script never shares
// a document with the password, authenticator or pairing code.
export default function GooglePage() {
  const button = useRef<HTMLDivElement>(null);
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [mobile, setMobile] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const intent = params.get("intent") === "signup" ? "signup" : "login";
    const pairing = params.get("mobile") === "1";
    setMobile(pairing);
    let active = true;
    let submitted = false;
    const script = document.createElement("script");
    const fail = () => {
      if (active) setError("Google sign-in couldn’t load. Check your connection and try again, or sign in with email.");
      active = false;
    };
    const timeout = window.setTimeout(fail, 30_000);

    async function finish({ credential }: { credential?: string }) {
      if (!active || submitted) return;
      if (!credential) return fail();
      submitted = true;
      setBusy(true);
      try {
        const result = await api.loginWithGoogleIdToken(credential, intent);
        if (!isMfaChallenge(result)) throw new Error();
        if (active) window.location.replace(mfaChallengeHref(result, intent === "signup", pairing));
      } catch (err) {
        if (!active) return;
        setBusy(false);
        setError(getApiStatus(err) === 409 ? "An account already exists. Use your original sign-in method."
          : authErrorMessage(err, "Google sign-in could not finish. Start again."));
      }
    }

    async function prepare() {
      const options = await api.listOAuthProviders();
      if (!active) return;
      if (intent === "signup" && options.email_signup_available === false) {
        window.clearTimeout(timeout);
        setError("New registrations are paused during the private beta.");
        return;
      }
      const google = options.providers.find(p => p.id === "google" && p.enabled);
      const clientId = google?.client_id;
      if (!clientId || !clientId.endsWith(".apps.googleusercontent.com")) return fail();
      const { nonce } = await api.googleSignInNonce();
      if (!active || !nonce) return fail();
      script.src = "https://accounts.google.com/gsi/client";
      script.async = true;
      script.onerror = fail;
      script.onload = () => {
        if (!active || !button.current) return;
        const identity = (window as Window & { google?: { accounts?: { id?: Identity } } }).google?.accounts?.id;
        if (!identity) return fail();
        try {
          identity.initialize({ client_id: clientId, nonce, ux_mode: "popup", callback: finish });
          identity.renderButton(button.current, {
            type: "standard", shape: "pill", size: "large", text: "continue_with",
            width: Math.min(400, Math.floor(button.current.clientWidth)),
          });
          window.clearTimeout(timeout);
          setReady(true);
        } catch {
          fail();
        }
      };
      document.head.appendChild(script);
    }

    prepare().catch(fail);
    return () => {
      active = false;
      window.clearTimeout(timeout);
      script.remove();
    };
  }, []);

  return (
    <main className="auth">
      <div className="auth-shell">
        <AuthBrand headline="One account at a time." lede="Choose the Google account you use for Woney." />
        <section className="auth-panel">
          <FadeIn y={10} className="auth-card">
            <h1>Sign in with Google</h1>
            <p className="sub">{mobile
              ? "Continue only if you started this sign-in on your phone. You’ll get a pairing code for the Woney app."
              : "Choose your Google account, then verify your sign-in with a code."}</p>
            {!error && (!ready || busy) && <p role="status" className="muted">{busy ? "Verifying…" : "Preparing Google sign-in…"}</p>}
            <div ref={button} hidden={!!error || busy} />
            {error && <p className="error" role="alert">{error}</p>}
            <p className="alt">
              {!busy && <button type="button" className="btn btn-ghost" onClick={() => window.location.reload()}>Start again</button>}
            </p>
            <a href="/login">Back to sign in</a>
          </FadeIn>
        </section>
      </div>
    </main>
  );
}
