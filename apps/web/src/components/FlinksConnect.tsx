"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BankStatus, ConnectionResponse } from "@woney/api-client";
import { rememberConnection } from "@/lib/afterSignIn";
import { api } from "@/lib/api";
import { getApiDetail, isUnauthorized, reconnectPath, userFacingError } from "@/lib/errors";

type Props = {
  householdId: string;
  connectionId?: string;
  status: BankStatus;
  onBusy: (busy: boolean) => void;
  onDone: (bank: ConnectionResponse) => void;
};

type Phase = "checking" | "ready" | "opening" | "open" | "saving" | "review";
const closed = new Set(["COMPONENT_CLOSE_SESSION", "COMPONENT_DENY_CONSENT", "COMPONENT_DENY_TERMS"]);
const expired = new Set(["UNAUTHORIZED", "SESSION_EXPIRED", "SESSION_NONEXISTENT", "TOKEN_INVALID", "INVALID_TOKEN"]);

function widgetOrigin(status: BankStatus): string | null {
  if (!status.flinks_connect_url || !["test", "live"].includes(status.flinks_mode)) return null;
  try {
    const url = new URL(status.flinks_connect_url);
    if (!/^https:\/\/[a-z0-9-]+-iframe\.private\.fin\.ag$/.test(url.origin)) return null;
    if ((url.hostname === "toolbox-iframe.private.fin.ag") !== (status.flinks_mode === "test")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

// The widget can put loginId on the message or in its REDIRECT URL.
// Extract only the identifier. Never follow the supplied URL or persist it.
function readLoginId(data: Record<string, unknown>) {
  const ids = [data.loginId, data.LoginId].filter((id) => id != null);
  if (typeof data.url === "string" && data.url.includes("?")) {
    const query = new URLSearchParams(data.url.slice(data.url.indexOf("?") + 1).split("#")[0]);
    ids.push(...query.getAll("loginId"), ...query.getAll("LoginId"));
  }
  const id = ids[0];
  return typeof id === "string" && ids.every((v) => v === id) &&
    /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id) ? id : null;
}

export default function FlinksConnect({ householdId, connectionId, status, onDone, onBusy }: Props) {
  const router = useRouter();
  const origin = widgetOrigin(status);
  const sandbox = status.flinks_mode === "test";
  const checkExisting = Boolean(origin && sandbox && !connectionId);
  const frame = useRef<HTMLIFrameElement>(null);
  const mounted = useRef(false);
  const lock = useRef(false);
  const [url, setUrl] = useState("");
  const [phase, setPhase] = useState<Phase>(checkExisting ? "checking" : "ready");
  const [problem, setProblem] = useState("");
  const [existing, setExisting] = useState<ConnectionResponse | null>(null);

  const signIn = useCallback(() => {
    rememberConnection("flinks");
    router.replace("/login");
  }, [router]);

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    if (checkExisting) {
      api.listConnections(householdId).then((banks) => {
        if (cancelled) return;
        const bank = banks.find((c) => c.provider === "flinks" && c.status !== "disconnected");
        setExisting(bank ?? null);
        setPhase(bank ? "review" : "ready");
      }).catch((error) => {
        if (cancelled) return;
        if (isUnauthorized(error)) return signIn();
        setProblem("We couldn’t check which banks are linked. Review them in Account before trying again.");
        setPhase("review");
      });
    }
    return () => {
      mounted.current = false;
      cancelled = true;
    };
  }, [checkExisting, householdId, signIn]);

  const reset = useCallback((error = "", review = false) => {
    lock.current = false;
    setUrl("");
    setProblem(error);
    setPhase(review ? "review" : "ready");
    onBusy(false);
  }, [onBusy]);

  const save = useCallback(async (loginId: string | null) => {
    if (!connectionId && !loginId) return reset("Flinks didn’t confirm the connection. Please try again.");
    setPhase("saving");
    setUrl("");
    try {
      const bank = connectionId
        ? await api.syncConnection(connectionId)
        : await api.createConnection(householdId, loginId!);
      if (mounted.current) onDone(bank);
    } catch (error) {
      if (!mounted.current) return;
      if (isUnauthorized(error)) return signIn();
      if (getApiDetail(error) === "flinks_duplicate") return reset("This bank is already linked.", true);
      reset("We couldn’t confirm the import. Check your linked banks before trying again.", true);
    }
  }, [householdId, connectionId, onDone, signIn, reset]);

  useEffect(() => {
    if (phase !== "open" || !origin) return;
    let finished = false;
    function message(event: MessageEvent) {
      if (finished || !frame.current || event.source !== frame.current.contentWindow || event.origin !== origin) return;
      let data = event.data;
      if (typeof data === "string") {
        try { data = JSON.parse(data); } catch { return; }
      }
      if (!data || typeof data !== "object") return;
      const code = data.flinksCode ?? data.FlinksCode;
      if (closed.has(data.step)) {
        finished = true;
        reset();
      } else if (expired.has(data.step) || expired.has(code) || data.step === "MAXIMUM_RETRY_REACHED") {
        finished = true;
        reset("This Flinks session ended. Open a new session to try again.");
      } else if (data.step === "REDIRECT") {
        finished = true;
        void save(readLoginId(data));
      }
    }
    window.addEventListener("message", message);
    return () => {
      finished = true;
      window.removeEventListener("message", message);
    };
  }, [origin, phase, reset, save]);

  async function open() {
    if (!origin || phase !== "ready" || lock.current) return;
    lock.current = true;
    onBusy(true);
    setProblem("");
    setPhase("opening");
    try {
      const { portal_url } = await api.createFlinksPortal(householdId, connectionId);
      if (!mounted.current) return;
      if (portal_url === null && connectionId) return save(null);
      const portal = portal_url && new URL(portal_url);
      if (!portal || portal.origin !== origin || portal.username || portal.password ||
        portal.pathname !== "/v2/" || sandbox !== (portal.searchParams.get("demo") === "true")) {
        return reset("We couldn’t verify the Flinks window. Please try again.");
      }
      setUrl(portal.href);
      setPhase("open");
    } catch (error) {
      if (!mounted.current) return;
      if (isUnauthorized(error)) return signIn();
      if (getApiDetail(error) === "flinks_duplicate") return reset("This bank is already linked.", true);
      reset(userFacingError(error, "Flinks couldn’t open. Try again or upload a statement."));
    }
  }

  const repair = existing && (existing.status === "error" || existing.status === "reauth");
  return <>
    <h2>{connectionId ? "Reconnect with Flinks" : sandbox ? "Flinks Capital" : "Link a bank with Flinks"}</h2>
    {!origin ? <p className="sub">
      Flinks is unavailable. <a href={`/connect?tab=csv&household=${encodeURIComponent(householdId)}`}>Upload a PDF or CSV</a> to add transactions.
    </p> : <>
      <p className="sub">{sandbox
        ? "Canadian test bank. Use only Flinks test credentials. Keep your real banking details private."
        : "Choose your bank and approve access in the Flinks window. Woney can only read your activity."}</p>
      {problem && <p role="alert" className="error">{problem}</p>}
      {phase === "checking" ? <p role="status">Checking linked banks…</p>
        : phase === "review" ? <div className="stack">
          {existing && <p className="sub">{repair ? "Your existing connection needs attention."
            : existing.status === "pending" ? "Bank linked. Transactions are still being prepared."
              : "Flinks Capital is already linked to this household."}</p>}
          {repair && <Link className="btn btn-primary" href={reconnectPath({
            connectionId: existing.id, householdId, institutionName: existing.institution_name, code: "FLINKS_LOGIN_REQUIRED",
          })}>Reconnect with Flinks</Link>}
          <Link className={`btn ${repair ? "btn-ghost" : "btn-primary"}`} href="/account#connections">Review linked banks</Link>
        </div>
        : phase === "open" ? <div className="stack">
          <iframe title="Flinks bank connection" ref={frame} src={url} referrerPolicy="no-referrer"
            style={{ width: "100%", height: "min(660px, 72dvh)", border: 0, borderRadius: 12 }} />
          <button type="button" className="btn btn-ghost" onClick={() => reset()}>Close Flinks</button>
        </div>
        : phase === "saving" ? <p className="sub" role="status">Checking your accounts and transactions…</p>
        : <button type="button" className="btn btn-primary" disabled={phase !== "ready"} onClick={open}>
          {phase === "opening" ? "Opening Flinks…" : connectionId ? "Reconnect with Flinks" :
            sandbox ? "Open test connection" : "Continue to Flinks"}
        </button>}
    </>}
  </>;
}
