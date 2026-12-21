"use client";

import { useEffect, useRef, useState } from "react";
import type { BankStatus } from "@woney/api-client";
import { api } from "@/lib/api";
import { userFacingError } from "@/lib/errors";

type Props = {
  householdId: string;
  connectionId?: string;
  status: BankStatus;
  onDone: () => void;
};

function widgetOrigin(status: BankStatus): string | null {
  if (!status.flinks_connect_url || !["test", "live"].includes(status.flinks_mode)) return null;
  try {
    const url = new URL(status.flinks_connect_url);
    if (!/^https:\/\/[a-z0-9-]+-iframe\.private\.fin\.ag$/.test(url.origin)) return null;
    if (url.hostname.startsWith("toolbox-") !== (status.flinks_mode === "test")) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export default function FlinksConnect({ householdId, connectionId, status, onDone }: Props) {
  const origin = widgetOrigin(status);
  const frame = useRef<HTMLIFrameElement>(null);
  const finishing = useRef(false);
  const [url, setUrl] = useState("");
  const [phase, setPhase] = useState<"ready" | "opening" | "syncing">("ready");
  const [problem, setProblem] = useState("");

  useEffect(() => {
    if (!url || !origin) return;
    function message(event: MessageEvent) {
      if (event.source !== frame.current?.contentWindow || event.origin !== origin || finishing.current) return;
      let data = event.data;
      if (typeof data === "string") {
        try { data = JSON.parse(data); } catch { return; }
      }
      if (!data || typeof data !== "object") return;
      if (["COMPONENT_CLOSE_SESSION", "COMPONENT_DENY_CONSENT", "COMPONENT_DENY_TERMS"].includes(data.step)) {
        setUrl("");
        return;
      }
      if (["UNAUTHORIZED", "SESSION_EXPIRED", "INVALID_TOKEN"].includes(data.flinksCode ?? data.FlinksCode)) {
        setUrl("");
        setProblem("The bank session expired. Start again to continue.");
        return;
      }
      if (data.step !== "REDIRECT") return;
      const loginId = data.loginId ?? data.LoginId;
      if (!connectionId && (typeof loginId !== "string" || !/^[a-f0-9-]{36}$/i.test(loginId))) {
        setUrl("");
        setProblem("Flinks didn’t confirm the connection. Please try again.");
        return;
      }
      finishing.current = true;
      setPhase("syncing");
      setUrl("");
      const save = connectionId
        ? api.syncConnection(connectionId)
        : api.createConnection(householdId, loginId);
      void save.then(onDone).catch((error) => {
        setProblem(userFacingError(error, "Check your accounts before trying again."));
        setPhase("ready");
      });
    }
    window.addEventListener("message", message);
    return () => window.removeEventListener("message", message);
  }, [origin, url, householdId, connectionId, onDone]);

  async function open() {
    if (!origin || phase !== "ready" || url) return;
    finishing.current = false;
    setProblem("");
    setPhase("opening");
    try {
      const { portal_url } = await api.createFlinksPortal(householdId, connectionId);
      if (!portal_url && connectionId) {
        setPhase("syncing");
        await api.syncConnection(connectionId);
        onDone();
        return;
      }
      if (!portal_url || new URL(portal_url).origin !== origin) {
        setProblem("We couldn’t verify the Flinks window. Please try again.");
        return;
      }
      setUrl(portal_url);
    } catch (error) {
      setProblem(userFacingError(error, "Flinks couldn’t open. Try again or upload a statement."));
    } finally {
      setPhase("ready");
    }
  }

  return <>
    <h2>{connectionId ? "Reconnect with Flinks" : "Link a bank with Flinks"}</h2>
    {!origin ? <p className="sub">
      Flinks is unavailable. <a href={`/connect?tab=csv&household=${encodeURIComponent(householdId)}`}>Upload a PDF or CSV</a> to add transactions.
    </p> : <>
      <p className="sub">{status.flinks_mode === "test"
        ? "Test connection only. Use sample data and keep real banking details out of this window."
        : "Choose your bank and approve access in the Flinks window. Woney can only read your activity."}</p>
      {problem && <p role="alert" className="error">{problem}</p>}
      {url ? <div className="stack">
        <iframe title="Flinks bank connection" ref={frame} src={url} referrerPolicy="no-referrer"
          style={{ width: "100%", height: "min(660px, 72dvh)", border: 0, borderRadius: 12 }} />
        <button type="button" className="btn btn-ghost" onClick={() => setUrl("")}>Close Flinks</button>
      </div> : <button type="button" className="btn btn-primary" disabled={phase !== "ready"} onClick={open}>
        {phase === "opening" ? "Opening Flinks…" : phase === "syncing" ? "Syncing accounts…" :
          status.flinks_mode === "test" ? "Open test connection" : "Continue to Flinks"}
      </button>}
    </>}
  </>;
}
