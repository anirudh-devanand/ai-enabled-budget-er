const key = "woney.connectTab";

// Only remember a method, never an arbitrary redirect or an account identifier.
export function rememberConnection(tab: string) {
  try { sessionStorage.setItem(key, tab); } catch { /* Sign-in can still proceed. */ }
}

export function afterSignIn() {
  try {
    const tab = sessionStorage.getItem(key);
    sessionStorage.removeItem(key);
    if (tab && ["flinks", "plaid", "brokerages", "csv", "demo"].includes(tab)) return "/connect?tab=" + tab;
  } catch { /* Storage unavailable. */ }
  return "/dashboard";
}
