import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { ApiError } from "@woney/api-client";

export const Revision = createContext(0);

export function outcomeUnknown(error: unknown) {
  return !(error instanceof ApiError) || error.status === 408 || error.status >= 500;
}

export function failure(error: unknown, fallback: string, write = false) {
  if (error instanceof ApiError) {
    if (error.status === 401) return "Your session ended. Sign out, then sign in again.";
    if (error.status === 429) return "Too many attempts. Wait a few minutes and try again.";
    if (error.status === 403) return "You don’t have access to this action.";
    if (error.status >= 400 && error.status < 500 && error.status !== 408) return fallback;
  }
  return write
    ? "We couldn’t confirm the change. Check your connection and refresh before trying again."
    : "Woney couldn’t reach the service. Check your connection and try again.";
}

/** Keep the last matching result while refreshing. Discard late or out-of-scope results. */
export function useData<T>(load: () => Promise<T>, scope = "") {
  const revision = useContext(Revision);
  const serial = useRef(0);
  const [state, setState] = useState<{ scope: string; data?: T; error?: string; busy: boolean }>({
    scope, busy: true,
  });
  const refresh = useCallback(async () => {
    const id = ++serial.current;
    setState((s) => ({ scope, data: s.scope === scope ? s.data : undefined, busy: true }));
    try {
      const data = await load();
      if (id === serial.current) setState({ scope, data, busy: false });
    } catch (error) {
      if (id !== serial.current) return;
      const message = failure(error, "This view couldn’t load. Try again.");
      setState((s) => ({ ...s, busy: false, error: message }));
    }
  }, [load, scope]);

  useEffect(() => {
    void refresh();
    return () => { serial.current++; };
  }, [refresh, revision]);

  return {
    refresh,
    busy: state.scope !== scope || state.busy,
    data: state.scope === scope ? state.data : undefined,
    error: state.scope === scope ? state.error : undefined,
  };
}

/** Share a synchronous lock across button taps and keyboard submission. */
export function useAction() {
  const locked = useRef(false);
  const [pending, setPending] = useState("");
  const [error, setError] = useState("");
  async function run(name: string, work: () => Promise<void>, describe: (err: unknown) => string) {
    if (locked.current) return;
    locked.current = true;
    setPending(name);
    setError("");
    try {
      await work();
    } catch (err) {
      setError(describe(err));
    } finally {
      locked.current = false;
      setPending("");
    }
  }
  return { run, pending, busy: Boolean(pending), error, setError };
}
