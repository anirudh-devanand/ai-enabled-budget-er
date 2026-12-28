"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { AuthBrand } from "@/components/AuthBrand";
import { FadeIn } from "@/components/MotionEnter";
import { WoneyLoader } from "@/components/WoneyLoader";
import { api } from "@/lib/api";
import { clearMfaChallenge, readMfaChallenge } from "@/lib/mfaChallenge";

export default function PairPage() {
  const router = useRouter();
  const started = useRef(false);
  const [pair, setPair] = useState<{ value: string; expires: number }>();
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!pair) return;
    const expire = () => {
      if (Date.now() >= pair.expires) {
        setPair(undefined);
        setError("The pairing code expired. Return to the app and start again.");
      }
    };
    const timeout = window.setTimeout(expire, Math.max(0, pair.expires - Date.now()));
    document.addEventListener("visibilitychange", expire);
    return () => {
      clearTimeout(timeout);
      document.removeEventListener("visibilitychange", expire);
    };
  }, [pair]);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const challenge = readMfaChallenge();
    if (!challenge?.mobile) {
      setError("Start sign-in again in the Woney app.");
      return;
    }
    clearMfaChallenge();
    api.createMobileHandoff(challenge.challenge_token).then(handoff => {
      if (!/^[A-Z0-9]{12}$/.test(handoff.pairing_code) || !(handoff.expires_in_seconds > 0)) throw new Error();
      setPair({ value: handoff.pairing_code, expires: Date.now() + handoff.expires_in_seconds * 1000 });
    }).catch(() => setError("Couldn’t pair your phone. Start sign-in again in the Woney app."));
  }, []);

  if (pair) {
    return (
      <main className="auth">
        <div className="auth-shell">
          <AuthBrand headline="Back to your phone." lede="You’ll complete verification in the Woney app." />
          <section className="auth-panel">
            <FadeIn y={10} className="auth-card">
              <h1>Pair your phone</h1>
              <p className="sub">Enter this one-time pairing code in Woney, then verify your sign-in in the app.</p>
              <p className="mono" aria-label="Pairing code" style={{ fontSize: "clamp(1.3rem, 6vw, 1.9rem)", color: "var(--text)" }}>
                {pair.value.match(/.{4}/g)?.join("-")}
              </p>
              <p className="muted">Keep this code private. Close this tab once you’ve paired your phone.</p>
              <button type="button" className="btn btn-ghost" onClick={() => {
                setPair(undefined);
                router.replace("/login");
              }}>Hide code and finish here</button>
            </FadeIn>
          </section>
        </div>
      </main>
    );
  }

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

  return <WoneyLoader label="Preparing your pairing code…" />;
}
