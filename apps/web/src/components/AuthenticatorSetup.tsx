"use client";

import { QRCodeSVG } from "qrcode.react";
import { useRef, useState } from "react";
import type { MfaEnrollResponse } from "@woney/api-client";
import { api } from "@/lib/api";
import { getApiStatus, userFacingError } from "@/lib/errors";

type Step = "ready" | "enroll" | "replace" | "codes" | "check";

export function AuthenticatorSetup({ linked, onLinked, onContinue }: {
  linked: boolean;
  onLinked: () => void;
  onContinue?: () => void;
}) {
  const [step, setStep] = useState<Step>("ready");
  const [enrollment, setEnrollment] = useState<MfaEnrollResponse>();
  const [recovery, setRecovery] = useState<string[]>([]);
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const replacing = step === "replace";

  function clear() {
    setEnrollment(undefined);
    setCode("");
    setError("");
    setRecovery([]);
    setStep("ready");
  }

  async function act() {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setError("");
    try {
      if (step === "ready") {
        if (linked) setStep("replace");
        else {
          setEnrollment(await api.enrollMfa());
          setStep("enroll");
        }
        return;
      }
      const result = replacing
        ? await api.regenerateRecoveryCodes(code.trim())
        : await api.activateMfa(code.trim());
      clear();
      setRecovery(result.recovery_codes);
      setStep("codes");
      onLinked();
    } catch (err) {
      const status = getApiStatus(err);
      if (step !== "ready" && (!status || status >= 500 || status === 408 || status === 409)) {
        clear();
        setStep("check");
        setError("We couldn’t confirm the change. Reload Account to check your sign-in settings. If you missed the recovery codes, keep your authenticator and generate a new set.");
      } else {
        setCode("");
        setError(userFacingError(err, "Couldn’t update verification. Check your code and try again."));
      }
    } finally {
      setBusy(false);
      locked.current = false;
    }
  }

  return (
    <div className="stack" style={{ gap: 12 }}>
      {step === "ready" && (
        <>
          <p className="muted" style={{ margin: 0 }}>
            {linked ? "Use your authenticator app or a recovery code when signing in."
              : "Email verification is on. Add an authenticator to use a code from your phone instead of email."}
          </p>
          <button className={linked ? "btn btn-ghost" : "btn btn-primary"} type="button" disabled={busy} onClick={act}>
            {busy ? "Starting…" : linked ? "Regenerate recovery codes" : "Add authenticator app"}
          </button>
          {onContinue && <button type="button" className="btn btn-ghost" onClick={onContinue} disabled={busy}>
            {linked ? "Continue" : "Keep using email codes"}
          </button>}
        </>
      )}
      {(step === "enroll" || replacing) && (
        <form className="stack" style={{ gap: 12 }} onSubmit={e => { e.preventDefault(); void act(); }}>
          {enrollment && <>
            <p className="muted" style={{ margin: 0 }}>
              Scan with your authenticator app or enter the setup key manually. Keep both private.
            </p>
            <QRCodeSVG value={enrollment.otpauth_uri} marginSize={4} size={195} level="M"
              style={{ maxWidth: "100%", height: "auto", borderRadius: 10 }} role="img" aria-label="Authenticator setup QR code" />
            <details>
              <summary style={{ cursor: "pointer", paddingBlock: 10 }}>Show manual setup key</summary>
              <label htmlFor="mfa-secret">Time-based key</label>
              <input id="mfa-secret" className="mono" value={enrollment.secret} readOnly onFocus={e => e.target.select()} />
            </details>
          </>}
          {replacing && <p className="muted">This invalidates all previous recovery codes. Enter your current authenticator code or an unused recovery code.</p>}
          <div className="field">
            <label htmlFor="mfa-code">{replacing ? "Authenticator or recovery code" : "Authenticator code"}</label>
            <input id="mfa-code" inputMode={replacing ? "text" : "numeric"} autoComplete="one-time-code"
              autoCapitalize="characters" spellCheck={false} disabled={busy} minLength={6} maxLength={replacing ? 32 : 6}
              required value={code} aria-describedby={error ? "mfa-error" : undefined}
              onChange={e => { setError(""); setCode(replacing ? e.target.value : e.target.value.replace(/\D/g, "")); }} />
          </div>
          <button className="btn btn-primary" disabled={busy || code.trim().length < 6}>
            {busy ? "Checking…" : replacing ? "Replace recovery codes" : "Confirm authenticator"}
          </button>
          <button className="btn btn-ghost" type="button" disabled={busy} onClick={clear}>Cancel</button>
        </form>
      )}
      {step === "codes" && (
        <>
          <strong role="status">Authenticator enabled</strong>
          <p className="muted" style={{ margin: 0 }}>Save these recovery codes somewhere safe. Each works once, and they won’t be shown again.</p>
          <ul aria-label="Recovery codes" className="mono" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))", gap: 8, listStyle: "none", padding: 0 }}>
            {recovery.map(value => <li key={value}>{value}</li>)}
          </ul>
          <button type="button" className="btn btn-primary" onClick={() => { clear(); onContinue?.(); }}>
            I’ve saved my codes
          </button>
        </>
      )}
      {error && <div id="mfa-error" role="alert" className="error">{error}</div>}
      {step === "check" && <a href="/account#security" className="btn btn-ghost">Reload Account</a>}
    </div>
  );
}
