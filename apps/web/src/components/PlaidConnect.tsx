"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { usePlaidLink } from "react-plaid-link";
import type { ConnectionResponse } from "@woney/api-client";
import { rememberConnection } from "@/lib/afterSignIn";
import { api } from "@/lib/api";
import { getApiDetail, isUnauthorized, userFacingError } from "@/lib/errors";

type Props = {
  householdId: string;
  reconnectId: string | null;
  sandbox: boolean;
  onBusy: (busy: boolean) => void;
};

type Failure = { message: string; review?: boolean };

function failureFor(err: unknown, submitted: boolean): Failure {
  switch (getApiDetail(err, "")) {
    case "plaid_setup":
      return { message: "Plaid setup is incomplete. Try again once the connection settings are updated." };
    case "plaid_unavailable":
      return { message: "Plaid is temporarily unavailable. Please try again in a few minutes." };
    case "plaid_duplicate":
      return { message: "This bank is already linked. Refresh it in Account.", review: true };
    case "plaid_incompatible":
      return { message: "This bank can’t share transactions with Woney. Choose another bank or upload a statement." };
    case "plaid_expired":
      return { message: "Your Plaid session expired. Start again to get a fresh link." };
    default:
      return submitted
        ? { message: "We couldn’t confirm the result. Check your linked banks before trying again.", review: true }
        : { message: userFacingError(err, "Couldn’t start Plaid. Please try again.") };
  }
}

export function PlaidConnect(props: Props) {
  const [attempt, setAttempt] = useState(0);
  // A retry owns a new token and a new Link handler. The hook disposes the old one.
  return <PlaidAttempt key={attempt} {...props} retry={() => setAttempt((n) => n + 1)} />;
}

function PlaidAttempt({ householdId, reconnectId, sandbox, onBusy, retry }: Props & { retry: () => void }) {
  const router = useRouter();
  const [token, setToken] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [stalled, setStalled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const request = useRef<ReturnType<typeof api.createPlaidLinkToken> | null>(null);
  const active = useRef(false);
  const phase = useRef<"idle" | "open" | "submitted">("idle");

  function signIn() {
    rememberConnection("plaid");
    router.replace("/login");
  }

  useEffect(() => {
    active.current = true;
    let cancelled = false;
    // Keep the in-flight request across React's development effect replay.
    request.current ??= api.createPlaidLinkToken(householdId, reconnectId || undefined);
    request.current.then((result) => {
      if (cancelled || phase.current !== "idle") return;
      if (!result.link_token || Boolean(result.update_mode) !== Boolean(reconnectId)) {
        setFailure({ message: "We couldn’t prepare this bank link. Please try again." });
        return;
      }
      setToken(result.link_token);
    }).catch((err) => {
      if (cancelled || phase.current !== "idle") return;
      if (isUnauthorized(err)) signIn();
      else setFailure(failureFor(err, false));
    });
    return () => {
      cancelled = true;
      active.current = false;
    };
  }, [householdId, reconnectId]);

  async function save(create: () => Promise<ConnectionResponse>) {
    if (!active.current || phase.current === "submitted") return;
    phase.current = "submitted";
    onBusy(true);
    setSaving(true);
    setFailure(null);
    try {
      const bank = await create();
      if (!active.current) return;
      router.replace(bank.status === "active" ? "/dashboard" : "/account#connections");
    } catch (err) {
      if (!active.current) return;
      if (isUnauthorized(err)) return signIn();
      setFailure(failureFor(err, true));
      onBusy(false);
      setSaving(false);
    }
  }

  const { ready, open, error } = usePlaidLink({
    token,
    onLoad: () => setLoaded(true),
    onSuccess: (publicToken, metadata) => {
      if (!active.current || phase.current !== "open") return;
      if (reconnectId) {
        // Update mode repairs the existing Item. It never exchanges a new public token.
        void save(() => api.completePlaidReauth(reconnectId));
      } else if (publicToken) {
        void save(() => api.createPlaidConnection(householdId, publicToken, metadata?.link_session_id));
      } else {
        phase.current = "idle";
        onBusy(false);
        setFailure({ message: "Plaid didn’t finish connecting. Please try again." });
      }
    },
    onExit: (err) => {
      if (!active.current || phase.current === "submitted") return;
      phase.current = "idle";
      onBusy(false);
      if (err) {
        setFailure({ message: err.error_code === "INVALID_LINK_TOKEN"
          ? "Your Plaid session expired. Start again to get a fresh link."
          : "Plaid couldn’t finish connecting. Please try again." });
      }
    },
  });

  const canOpen = ready && loaded;
  useEffect(() => {
    if (!token || canOpen || failure || saving) return;
    const timer = setTimeout(() => setStalled(true), 20_000);
    return () => clearTimeout(timer);
  }, [token, canOpen, failure, saving]);

  const reload = Boolean(error || (stalled && !canOpen));
  return (
    <>
      <p className="sub">
        {sandbox ? "Test mode. Use only Plaid test credentials." : "Select your bank and authorize access in Plaid."}
      </p>
      {saving ? (
        <p role="status" className="sub">Connecting your bank and checking for transactions…</p>
      ) : failure || reload ? (
        <div className="plaid-recovery">
          <p className="error" role="alert">
            {failure?.message ?? "Couldn’t load Plaid Link. Check your connection and reload this page."}
          </p>
          {failure?.review ? (
            <Link className="btn btn-primary" href="/account#connections">Review linked banks</Link>
          ) : (
            <button type="button" className="btn btn-primary" onClick={reload ? () => window.location.reload() : retry}>
              {reload ? "Reload page" : "Try again"}
            </button>
          )}
        </div>
      ) : (
        <button
          type="button"
          className="btn btn-primary"
          disabled={!canOpen}
          onClick={() => {
            if (!canOpen || phase.current !== "idle") return;
            phase.current = "open";
            onBusy(true);
            try {
              open();
            } catch {
              phase.current = "idle";
              onBusy(false);
              setFailure({ message: "Plaid Link couldn’t open. Please try again." });
            }
          }}
        >
          {!canOpen ? "Preparing Link…" : reconnectId ? "Reconnect with Plaid" : "Open Plaid Link"}
        </button>
      )}
      {sandbox && !reconnectId && !saving && phase.current !== "submitted" && (
        <div className="plaid-sandbox">
          <div>
            <strong>Tartan-Dominion Bank of Canada</strong>
            <p className="sub">Add sample accounts and transactions without signing in.</p>
          </div>
          <button type="button" className="btn btn-ghost" onClick={() => {
            if (phase.current === "idle") void save(() => api.createPlaidSandboxConnection(householdId));
          }}>
            Add test bank
          </button>
        </div>
      )}
    </>
  );
}
