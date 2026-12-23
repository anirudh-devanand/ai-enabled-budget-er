"use client";

import { AIOption } from "@/components/AIOption";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useState } from "react";
import type {
  CategoryResponse,
  ConnectionResponse,
  DeleteRequestResponse,
  UserResponse,
} from "@woney/api-client";
import { BankLogo } from "@/components/BankLogo";
import { CategoryGlyph } from "@/components/CategoryIcon";
import { FadeIn } from "@/components/MotionEnter";
import { AccountSkeleton } from "@/components/Skeleton";
import { CategoryIcon, AppShell } from "@/components/ui";
import { api } from "@/lib/api";
import { promptBankReauth } from "@/lib/bankSync";
import {
  getApiDetail,
  isUnauthorized,
  parseItemLoginRequired,
  reconnectPath,
  userFacingError,
} from "@/lib/errors";

const PILL_EASE = [0.22, 1, 0.36, 1] as const;

function formatSynced(iso: string | null | undefined) {
  if (!iso) return "Never synced";
  try {
    return `Synced ${new Date(iso).toLocaleDateString("en-CA", {
      year: "numeric",
      month: "short",
      day: "numeric",
    })}`;
  } catch {
    return `Synced ${iso.slice(0, 10)}`;
  }
}

type DeleteStep = "idle" | "confirm";

export default function AccountPage() {
  const router = useRouter();
  const reduceMotion = useReducedMotion();
  const [loadError, setLoadError] = useState("");
  const [user, setUser] = useState<UserResponse | null>(null);
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [displayName, setDisplayName] = useState("");
  const [connections, setConnections] = useState<ConnectionResponse[]>([]);
  const [bankLoad, setBankLoad] = useState<"loading" | "ready" | "failed">("loading");
  const [disconnectId, setDisconnectId] = useState<string | null>(null);
  const [bankError, setBankError] = useState<{ id: string; message: string } | null>(null);
  const [categories, setCategories] = useState<CategoryResponse[]>([]);
  const [icons, setIcons] = useState<string[]>([]);
  const [colors, setColors] = useState<string[]>([]);
  const [toast, setToast] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [syncingId, setSyncingId] = useState<string | null>(null);
  const [editingCat, setEditingCat] = useState<string | null>(null);
  const [extrasAvailable, setExtrasAvailable] = useState(true);

  const [deleteStep, setDeleteStep] = useState<DeleteStep>("idle");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleteChallenge, setDeleteChallenge] = useState<DeleteRequestResponse | null>(null);
  const [deletePassword, setDeletePassword] = useState("");
  const [deleteEmailConfirm, setDeleteEmailConfirm] = useState("");
  const [deleteCode, setDeleteCode] = useState("");
  const [deletePhrase, setDeletePhrase] = useState("");

  const [mfaBusy, setMfaBusy] = useState(false);
  const [mfaError, setMfaError] = useState<string | null>(null);
  const [mfaSecret, setMfaSecret] = useState<string | null>(null);
  const [mfaUri, setMfaUri] = useState<string | null>(null);
  const [mfaCode, setMfaCode] = useState("");
  const [showManualSecret, setShowManualSecret] = useState(false);
  const [disablePassword, setDisablePassword] = useState("");
  const [recoveryCodes, setRecoveryCodes] = useState<string[] | null>(null);

  const load = useCallback(async () => {
    const [me, households] = await Promise.all([api.me(), api.listHouseholds()]);
    setUser(me);
    setDisplayName(me.display_name);
    const hid = households[0]?.id ?? null;
    setHouseholdId(hid);
    if (!hid) {
      setConnections([]);
      setBankLoad("ready");
      return;
    }

    try {
      setConnections(await api.listConnections(hid));
      setBankLoad("ready");
    } catch (err) {
      if (isUnauthorized(err)) throw err;
      setBankLoad("failed");
    }
    try {
      const [cats, iconOpts] = await Promise.all([
        api.listCategories(hid),
        api.listCategoryIcons(),
      ]);
      setCategories(cats);
      setIcons(iconOpts.icons);
      setColors(iconOpts.colors);
      setExtrasAvailable(true);
    } catch {
      try {
        setCategories(await api.listCategories());
      } catch {
        setCategories([]);
      }
      setExtrasAvailable(false);
    }
  }, []);

  const refreshAccount = useCallback(async () => {
    setLoadError("");
    try { await load(); }
    catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setLoadError(userFacingError(err, "We couldn’t load your account."));
    }
  }, [load, router]);

  useEffect(() => { void refreshAccount(); }, [refreshAccount]);

  async function saveProfile() {
    setBusy(true);
    try {
      const updated = await api.updateMe(displayName.trim());
      setUser(updated);
      setToast("Profile saved");
      setTimeout(() => setToast(null), 2500);
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setToast("Could not save profile. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  async function saveCategoryPref(cat: CategoryResponse, iconKey: string, color: string) {
    if (!householdId || !extrasAvailable) {
      setToast("Category styling needs the latest API deploy");
      return;
    }
    const updated = await api.updateCategoryPreference(cat.id, householdId, iconKey, color);
    setCategories((prev) => prev.map((c) => (c.id === cat.id ? updated : c)));
    setEditingCat(null);
    setToast(`Updated ${cat.name}`);
    setTimeout(() => setToast(null), 2500);
  }

  useEffect(() => {
    if (bankLoad !== "loading" && window.location.hash === "#connections") {
      document.getElementById("connections")?.scrollIntoView({ block: "start" });
    }
  }, [bankLoad]);

  async function updateBank(connection: ConnectionResponse, disconnect = false) {
    if (syncingId) return;
    const connectionId = connection.id;
    setSyncingId(connectionId);
    setBankError(null);
    try {
      const updated = !disconnect ? await api.syncConnection(connectionId)
        : connection.provider === "flinks" ? await api.disconnectFlinks(connectionId)
          : await api.disconnectPlaid(connectionId);
      setConnections((prev) => prev.map((c) => c.id === connectionId ? updated : c));
      setDisconnectId(null);
      setToast(disconnect ? "Bank disconnected" : updated.status === "active" ? "Accounts refreshed" : null);
    } catch (err) {
      if (isUnauthorized(err)) return router.replace("/login");
      const reauth = parseItemLoginRequired(err);
      if (!disconnect && reauth) {
        setConnections((prev) => prev.map((c) => c.id === connectionId ? { ...c, status: "reauth" } : c));
        promptBankReauth([reauth]);
      } else {
        setBankError({
          id: connectionId,
          message: disconnect
            ? "We couldn’t confirm the disconnect. Reload your account to check before trying again."
            : userFacingError(err, "Couldn’t sync this bank. Please try again."),
        });
      }
    } finally {
      setSyncingId(null);
      setTimeout(() => setToast(null), 2500);
    }
  }
  function resetDeleteForm() {
    setDeleteStep("idle");
    setDeleteChallenge(null);
    setDeletePassword("");
    setDeleteEmailConfirm("");
    setDeleteCode("");
    setDeletePhrase("");
    setDeleteError(null);
  }

  async function startDelete() {
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      const challenge = await api.requestAccountDeletion();
      setDeleteChallenge(challenge);
      if (challenge.delivery === "inline" && challenge.code) {
        setDeleteCode(challenge.code);
      } else {
        setDeleteCode("");
      }
      setDeleteStep("confirm");
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setDeleteError(userFacingError(err, "Could not start deletion. Please try again."));
    } finally {
      setDeleteBusy(false);
    }
  }

  async function confirmDelete() {
    if (!deleteChallenge) return;
    setDeleteBusy(true);
    setDeleteError(null);
    try {
      await api.confirmAccountDeletion({
        code: deleteCode.trim(),
        confirm: "DELETE",
        password: deleteChallenge.requires_password ? deletePassword : undefined,
        email_confirm: deleteChallenge.requires_password ? undefined : deleteEmailConfirm.trim(),
      });
      router.replace("/login");
    } catch (err) {
      // Wrong password/code is 401 — keep the form unless the session is gone.
      const raw = getApiDetail(err, "");
      const lower = raw.toLowerCase();
      if (
        isUnauthorized(err) &&
        (lower.includes("not authenticated") ||
          lower.includes("credentials") ||
          lower.includes("token"))
      ) {
        router.replace("/login");
        return;
      }
      setDeleteError(userFacingError(err, "Could not delete account. Please try again."));
    } finally {
      setDeleteBusy(false);
    }
  }

  async function startMfaEnroll() {
    setMfaBusy(true);
    setMfaError(null);
    setRecoveryCodes(null);
    setShowManualSecret(false);
    try {
      const enrolled = await api.enrollMfa();
      setMfaSecret(enrolled.secret);
      setMfaUri(enrolled.otpauth_uri);
      setMfaCode("");
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setMfaError(userFacingError(err, "Could not start MFA enrollment. Please try again."));
    } finally {
      setMfaBusy(false);
    }
  }

  async function activateMfa() {
    setMfaBusy(true);
    setMfaError(null);
    try {
      const result = await api.activateMfa(mfaCode.trim());
      setRecoveryCodes(result.recovery_codes);
      setMfaSecret(null);
      setMfaUri(null);
      setMfaCode("");
      setShowManualSecret(false);
      const me = await api.me();
      setUser(me);
      setToast("Authenticator enabled");
      setTimeout(() => setToast(null), 2500);
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setMfaError(userFacingError(err, "That code didn’t work. Try again."));
    } finally {
      setMfaBusy(false);
    }
  }

  async function disableMfa() {
    setMfaBusy(true);
    setMfaError(null);
    try {
      await api.disableMfa(disablePassword || undefined);
      setDisablePassword("");
      const me = await api.me();
      setUser(me);
      setToast("Sign-in MFA turned off");
      setTimeout(() => setToast(null), 2500);
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setMfaError(userFacingError(err, "Could not disable MFA. Please try again."));
    } finally {
      setMfaBusy(false);
    }
  }

  async function enableEmailMfa() {
    setMfaBusy(true);
    setMfaError(null);
    try {
      await api.enableMfa();
      const me = await api.me();
      setUser(me);
      setToast("Email MFA turned on");
      setTimeout(() => setToast(null), 2500);
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setMfaError(userFacingError(err, "Could not enable MFA. Please try again."));
    } finally {
      setMfaBusy(false);
    }
  }

  async function regenRecoveryCodes() {
    setMfaBusy(true);
    setMfaError(null);
    try {
      const result = await api.regenerateRecoveryCodes();
      setRecoveryCodes(result.recovery_codes);
      setToast("New recovery codes generated");
      setTimeout(() => setToast(null), 2500);
    } catch (err) {
      if (isUnauthorized(err)) router.replace("/login");
      else setMfaError(userFacingError(err, "Could not regenerate codes. Please try again."));
    } finally {
      setMfaBusy(false);
    }
  }

  if (!user) {
    return (
      <AppShell onRefresh={refreshAccount}>
        {loadError ? <p className="error" role="alert">{loadError} <button className="btn btn-ghost" onClick={refreshAccount}>Try again</button></p> : <AccountSkeleton />}
      </AppShell>
    );
  }

  const initial = (displayName || user.email || "W").trim().charAt(0).toUpperCase();
  const codeLabel =
    deleteChallenge?.delivery === "totp"
      ? "Authenticator code"
      : deleteChallenge?.delivery === "email"
        ? "Email code"
        : "Confirmation code";

  return (
    <AppShell householdId={householdId} onRefresh={refreshAccount}>
      {loadError && <p className="error" role="alert">{loadError} <button className="btn btn-ghost" onClick={refreshAccount}>Try again</button></p>}
      <FadeIn>
      <div className="page-header">
        <div>
          <h1>Account</h1>
          <p>
            Profile, linked banks, and category styling. The Assistant uses
            privacy-filtered summaries — full account numbers are never sent to the AI.
          </p>
        </div>
        {householdId && (
          <div className="page-actions">
            <Link href={`/connect?household=${householdId}`} className="btn btn-primary">
              Link a bank
            </Link>
          </div>
        )}
      </div>

      {toast && <div className="toast">{toast}</div>}

      <section className="account-hero">
        <div className="account-avatar" aria-hidden>
          {initial}
        </div>
        <div>
          <h2>{displayName || "Your account"}</h2>
          <p>{user.email}</p>
        </div>
      </section>

      <AIOption/>
      <div className="account-grid">
        <section className="account-panel">
          <h3>Profile</h3>
          <p className="panel-lede">How your name appears across Woney.</p>
          <div className="field">
            <label htmlFor="email">Email</label>
            <input id="email" value={user.email} disabled />
          </div>
          <div className="field">
            <label htmlFor="name">Display name</label>
            <input
              id="name"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              autoComplete="name"
            />
          </div>
          <button type="button" className="btn btn-primary" onClick={saveProfile} disabled={busy}>
            Save profile
          </button>
        </section>

        <section className="account-panel" id="security">
          <h3>Security</h3>
          <p className="panel-lede">
            Sign-in MFA is on by default: we email you a code each time you sign in. You can add an
            authenticator app as a backup, or turn MFA off later.
          </p>
          {user.mfa_enabled ? (
            <>
              <p className="muted" style={{ marginTop: 0 }}>
                Email MFA is <strong>on</strong>
                {user.authenticator_enabled ? " · Authenticator app linked" : ""}.
              </p>
              {!user.authenticator_enabled && !mfaSecret && (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={startMfaEnroll}
                  disabled={mfaBusy}
                  style={{ marginRight: 8 }}
                >
                  {mfaBusy ? "Starting…" : "Add authenticator app"}
                </button>
              )}
              {user.authenticator_enabled && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={regenRecoveryCodes}
                  disabled={mfaBusy}
                  style={{ marginRight: 8 }}
                >
                  {mfaBusy ? "Working…" : "Regenerate recovery codes"}
                </button>
              )}
              <div className="stack" style={{ gap: 10, marginTop: 14, maxWidth: 360 }}>
                <div className="field">
                  <label htmlFor="disable-mfa-password">Password to turn MFA off</label>
                  <input
                    id="disable-mfa-password"
                    type="password"
                    autoComplete="current-password"
                    value={disablePassword}
                    onChange={(e) => setDisablePassword(e.target.value)}
                    placeholder={user.email.includes("@") ? "Required if you use a password" : ""}
                  />
                </div>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={disableMfa}
                  disabled={mfaBusy}
                >
                  Turn off MFA
                </button>
              </div>
            </>
          ) : (
            <>
              <p className="muted" style={{ marginTop: 0 }}>
                MFA is <strong>off</strong>. Bank linking requires it to be on.
              </p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={enableEmailMfa}
                disabled={mfaBusy}
              >
                {mfaBusy ? "Enabling…" : "Turn on email MFA"}
              </button>
            </>
          )}
          {mfaSecret ? (
            <div className="stack" style={{ gap: 12, marginTop: 16 }}>
              <p className="muted" style={{ marginTop: 0 }}>
                Scan this QR code with your authenticator app, then enter the 6-digit code.
              </p>
              {mfaUri && (
                // eslint-disable-next-line @next/next/no-img-element
                <img
                  src={`https://api.qrserver.com/v1/create-qr-code/?size=200x200&data=${encodeURIComponent(mfaUri)}`}
                  alt="Authenticator QR code"
                  width={200}
                  height={200}
                  style={{ borderRadius: 12, background: "#fff", padding: 8 }}
                />
              )}
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setShowManualSecret((v) => !v)}
              >
                {showManualSecret ? "Hide manual setup" : "Can’t scan? Enter key manually"}
              </button>
              {showManualSecret && (
                <div className="field">
                  <label htmlFor="mfa-secret">Secret key</label>
                  <input id="mfa-secret" value={mfaSecret} readOnly className="mono" />
                </div>
              )}
              <div className="field">
                <label htmlFor="mfa-code">Authenticator code</label>
                <input
                  id="mfa-code"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={mfaCode}
                  onChange={(e) => setMfaCode(e.target.value)}
                  placeholder="6-digit code"
                />
              </div>
              {mfaError && <div className="error">{mfaError}</div>}
              <button
                type="button"
                className="btn btn-primary"
                onClick={activateMfa}
                disabled={mfaBusy || mfaCode.trim().length < 6}
              >
                {mfaBusy ? "Activating…" : "Confirm authenticator"}
              </button>
            </div>
          ) : (
            mfaError && <div className="error" style={{ marginTop: 12 }}>{mfaError}</div>
          )}
          {recoveryCodes && recoveryCodes.length > 0 && (
            <div style={{ marginTop: 16 }}>
              <p className="muted" style={{ marginTop: 0 }}>
                Save these recovery codes somewhere safe — each works once.
              </p>
              <ul className="mono" style={{ fontSize: "0.85rem", paddingLeft: 18 }}>
                {recoveryCodes.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </div>
          )}
        </section>      </div>

      <div className="section-title" id="connections">Linked banks</div>
      <div className="list-card" style={{ marginBottom: 28, overflow: "hidden" }}>
        {bankLoad === "loading" && <p className="bank-notice" role="status">Checking your linked banks…</p>}
        {bankLoad === "failed" && (
          <div className="bank-notice" role="alert">
            We couldn’t check your linked banks.{" "}
            <button type="button" className="btn btn-ghost" onClick={refreshAccount}>Try again</button>
          </div>
        )}
        {bankLoad === "ready" && connections.map((c) => (
          <div className="bank-row" key={c.id}>
            <BankLogo institutionName={c.institution_name || c.provider} />
            <div className="bank-row-meta">
              <div className="name">{c.institution_name || `${c.provider} connection`}</div>
              <div className="sub">
                <motion.span
                  key={`${c.id}-${c.status}`}
                  className={`status-pill${c.status === "error" || c.status === "reauth" ? " status-pill--error" : ""}`}
                  initial={reduceMotion ? false : { opacity: 0, scale: 0.92 }}
                  animate={{ opacity: 1, scale: 1 }}
                  transition={{ duration: reduceMotion ? 0 : 0.22, ease: PILL_EASE }}
                >
                  {c.status === "reauth" ? "Sign in again" : c.status}
                </motion.span>
                <span>{formatSynced(c.last_synced_at)}</span>
                <span style={{ textTransform: "capitalize" }}>{c.provider}</span>
              </div>
            </div>
            {c.status !== "disconnected" && (
              <div className="bank-actions">
                {disconnectId === c.id ? (
                  <>
                    <button className="btn btn-ghost" type="button" disabled={!!syncingId}
                      onClick={() => { setDisconnectId(null); setBankError(null); }}>Cancel</button>
                    <button className="btn btn-primary" type="button" disabled={!!syncingId}
                      onClick={() => updateBank(c, true)}>
                      {syncingId === c.id ? "Disconnecting…" : "Confirm disconnect"}
                    </button>
                  </>
                ) : (
                  <>
                    {(c.status === "reauth" && c.provider === "plaid") ||
                      (c.provider === "flinks" && (c.status === "reauth" || c.status === "error")) ? (
                      <Link
                        className="btn btn-primary"
                        href={reconnectPath({
                          connectionId: c.id, householdId: c.household_id,
                          institutionName: c.institution_name,
                          code: c.provider === "flinks" ? "FLINKS_LOGIN_REQUIRED" : "ITEM_LOGIN_REQUIRED",
                        })}
                      >
                        Reconnect with {c.provider === "flinks" ? "Flinks" : "Plaid"}
                      </Link>
                    ) : null}
                    {c.status !== "reauth" && (
                      <button
                        type="button"
                        className="btn btn-ghost"
                        disabled={c.provider === "csv" || !!syncingId}
                        title={c.provider === "csv" ? "Uploaded documents can’t re-sync" : "Refresh accounts"}
                        onClick={() => updateBank(c)}
                      >
                        {syncingId === c.id ? "Syncing…" : "Sync"}
                      </button>
                    )}
                    {(c.provider === "plaid" || c.provider === "flinks") && (
                      <button type="button" className="btn btn-ghost" disabled={!!syncingId}
                        onClick={() => { setDisconnectId(c.id); setBankError(null); }}>
                        Disconnect
                      </button>
                    )}
                  </>
                )}
              </div>
            )}
            {(c.provider === "plaid" || c.provider === "flinks") && (
              <div className="bank-guidance" role="status">
                {disconnectId === c.id
                  ? c.provider === "flinks"
                    ? "Woney will stop syncing and forget this bank login. Your past activity stays in Woney. This won’t delete records at Flinks."
                    : "Disconnect this bank? Woney will stop syncing it and keep your imported accounts and transactions."
                  : c.status === "pending"
                    ? "Bank linked. Transactions are still being prepared. Choose Sync in a few minutes."
                    : c.status === "error"
                      ? c.provider === "flinks"
                        ? "Choose Sync to retry the import. If it fails again, reconnect with Flinks."
                        : "Your bank is linked. Choose Sync to retry the import."
                      : c.status === "disconnected"
                        ? "Sync stopped. Previously imported accounts and transactions are still available."
                        : null}
              </div>
            )}
            {bankError?.id === c.id && (
              <p className="bank-guidance error" role="alert">{bankError.message}</p>
            )}
          </div>
        ))}
        {bankLoad === "ready" && connections.length === 0 && (
          <div style={{ padding: 28 }}>
            <p className="muted" style={{ marginTop: 0 }}>
              No banks linked yet. Connect a bank or upload a PDF or CSV statement.
            </p>
            {householdId && (
              <Link href={`/connect?household=${householdId}`} className="btn btn-primary">
                Link a bank
              </Link>
            )}
          </div>
        )}
      </div>

      <div className="section-title">Category icons & colors</div>
      <p className="muted" style={{ marginTop: 0 }}>
        Pick an icon and chip color for each spending bucket.
      </p>
      <div className="list-card">
        {categories.map((c) => (
          <div key={c.id} style={{ borderBottom: "1px solid var(--border)" }}>
            <div className="txn-row" style={{ borderBottom: "none" }}>
              <CategoryIcon name={c.name} pref={c} />
              <div className="txn-meta">
                <div className="name">{c.name}</div>
                <div className="sub">{c.slug}</div>
              </div>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setEditingCat(editingCat === c.id ? null : c.id)}
              >
                {editingCat === c.id ? "Close" : "Customize"}
              </button>
            </div>
            {editingCat === c.id && (
              <div style={{ padding: "0 16px 16px 74px" }}>
                {icons.length === 0 ? (
                  <p className="muted">Customization requires the latest API.</p>
                ) : (
                  <>
                    <div className="muted" style={{ marginBottom: 8, fontSize: "0.8rem" }}>
                      Icon
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
                      {icons.map((icon) => (
                        <button
                          key={icon}
                          type="button"
                          className="cat-icon"
                          style={{
                            background: c.color || "#f3ead5",
                            border:
                              c.icon_key === icon
                                ? "2px solid var(--text)"
                                : "1px solid var(--border)",
                            cursor: "pointer",
                          }}
                          onClick={() => saveCategoryPref(c, icon, c.color || "#f3ead5")}
                          title={icon}
                        >
                          <CategoryGlyph name={icon} />
                        </button>
                      ))}
                    </div>
                    <div className="muted" style={{ marginBottom: 8, fontSize: "0.8rem" }}>
                      Chip color
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                      {colors.map((color) => (
                        <button
                          key={color}
                          type="button"
                          style={{
                            width: 28,
                            height: 28,
                            borderRadius: 8,
                            background: color,
                            border:
                              c.color === color
                                ? "2px solid var(--text)"
                                : "1px solid var(--border)",
                            cursor: "pointer",
                          }}
                          onClick={() => saveCategoryPref(c, c.icon_key || "other", color)}
                          aria-label={color}
                        />
                      ))}
                    </div>
                  </>
                )}
              </div>
            )}
          </div>
        ))}
      </div>

      <div className="section-title">Danger zone</div>
      <section className="account-panel account-danger">
        <h3>Delete account</h3>
        <p className="panel-lede">
          Permanently remove your account, bank links, transactions, and assistant history. This
          cannot be undone.
        </p>

        {deleteStep === "idle" && (
          <>
            {deleteError && <div className="error">{deleteError}</div>}
            <button
              type="button"
              className="btn btn-danger"
              onClick={startDelete}
              disabled={deleteBusy}
            >
              {deleteBusy ? "Preparing…" : "Delete account"}
            </button>
          </>
        )}

        {deleteStep === "confirm" && deleteChallenge && (
          <div className="delete-flow">
            <p className="muted" style={{ marginTop: 0 }}>
              {deleteChallenge.message}
            </p>
            {deleteChallenge.delivery === "inline" && deleteChallenge.code && (
              <p className="delete-inline-code">
                Your code: <strong>{deleteChallenge.code}</strong>
              </p>
            )}

            {deleteChallenge.requires_password ? (
              <div className="field">
                <label htmlFor="delete-password">Password</label>
                <input
                  id="delete-password"
                  type="password"
                  autoComplete="current-password"
                  value={deletePassword}
                  onChange={(e) => setDeletePassword(e.target.value)}
                />
              </div>
            ) : (
              <div className="field">
                <label htmlFor="delete-email">Re-enter your email</label>
                <input
                  id="delete-email"
                  type="email"
                  autoComplete="email"
                  value={deleteEmailConfirm}
                  onChange={(e) => setDeleteEmailConfirm(e.target.value)}
                />
              </div>
            )}

            <div className="field">
              <label htmlFor="delete-code">{codeLabel}</label>
              <input
                id="delete-code"
                inputMode="numeric"
                autoComplete="one-time-code"
                value={deleteCode}
                onChange={(e) => setDeleteCode(e.target.value)}
                placeholder={deleteChallenge.delivery === "totp" ? "6-digit code" : "Code"}
              />
            </div>

            <div className="field">
              <label htmlFor="delete-phrase">
                Type <span className="mono">DELETE</span> to confirm
              </label>
              <input
                id="delete-phrase"
                value={deletePhrase}
                onChange={(e) => setDeletePhrase(e.target.value)}
                autoComplete="off"
              />
            </div>

            {deleteError && <div className="error">{deleteError}</div>}

            <div className="delete-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={resetDeleteForm}
                disabled={deleteBusy}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={confirmDelete}
                disabled={
                  deleteBusy ||
                  deletePhrase !== "DELETE" ||
                  !deleteCode.trim() ||
                  (deleteChallenge.requires_password
                    ? deletePassword.length < 8
                    : !deleteEmailConfirm.trim())
                }
              >
                {deleteBusy ? "Deleting…" : "Permanently delete"}
              </button>
            </div>
          </div>
        )}
      </section>
      </FadeIn>
    </AppShell>
  );
}
