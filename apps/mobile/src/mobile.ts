import type { BudgetDetailResponse, WoneyClient } from "@woney/api-client";

/** Split labels explain a target. Spending is only known for the whole category. */
export function monthlyTargets(budget: BudgetDetailResponse | null | undefined, names: Record<string, string>) {
  return (budget?.categories ?? []).map((row) => {
    const name = names[row.category_id] ?? "Category";
    const parts = budget?.allocations?.filter((a) => a.category_id === row.category_id) ?? [];
    const breakdown = parts.length === 1 && parts[0].label === name ? [] : parts;
    return { ...row, name, breakdown, search: [name, ...breakdown.map((p) => p.label)].join(" ") };
  });
}

/** Accept either a site origin or an older /connect setting, never a login or callback URL. */
export function webOrigin(value?: string) {
  return (value?.trim() || "https://woneyai.vercel.app").replace(/\/+$/, "").replace(/\/connect$/, "");
}

export type ConnectTab = "plaid" | "flinks" | "brokerages" | "csv";

export function allowCloudAI(settings?: { enabled: boolean; available: boolean }, busy = false, error?: string) {
  return !!(settings?.enabled && settings.available && !busy && !error);
}

export function initialRowSelection(rows: { id: string; duplicate: boolean; already_imported: boolean }[]) {
  return rows.filter((row) => !row.duplicate && !row.already_imported).map((row) => row.id);
}

export function statementType(name: string, size?: number) {
  if (size != null && (size <= 0 || size > 5_000_000)) return null;
  if (/\.pdf$/i.test(name)) return "application/pdf";
  if (/\.csv$/i.test(name)) return "text/csv";
  return null;
}

/** Use provider metadata, never the customer's account nickname, to classify a balance. */
export function isInvestment(account: { provider?: string; type: string }) {
  return account.provider === "snaptrade" || /^(investment|brokerage|securities)$/i.test(account.type);
}

/** A transaction may only appear in a cash report after its account is classified. */
export async function cashReportRows(client: Pick<WoneyClient, "listAccounts" | "listAllTransactions">, householdId: string) {
  const [accounts, transactions] = await Promise.all([
    client.listAccounts(householdId, true), client.listAllTransactions(householdId),
  ]);
  const cash = new Set(accounts.filter((account) => !isInvestment(account)).map((account) => account.id));
  return transactions.filter((row) => cash.has(row.account_id));
}

export function flowCurrencies(accounts: { currency: string; hidden?: boolean; type: string; provider?: string }[]) {
  const codes = new Set(["CAD", "USD"]);
  for (const account of accounts) {
    const code = account.currency?.trim().toUpperCase();
    if (!account.hidden && !isInvestment(account) && /^[A-Z]{3}$/.test(code) && code !== "XXX") codes.add(code);
  }
  return [...codes];
}

export function connectUrl(tab: ConnectTab, value?: string) {
  const base = webOrigin(value);
  if (!/^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(base)) throw new Error("Check the web URL.");
  return `${base}/connect?tab=${tab}`;
}

export function canManageBank(bank: {provider: string; status: string}) {
  return (bank.provider === "plaid" || bank.provider === "flinks") && bank.status !== "disconnected";
}

export function manageBanksUrl(value?: string) {
  const origin = new URL(connectUrl("plaid", value)).origin;
  return origin + "/account#connections";
}

export function bankSyncLabel(status?: string, lastSync?: string | null) {
  if (status === "disconnected") return "Disconnected. Your past activity is still available.";
  if (status === "pending") return "Sync pending. Check back for the rest of your history.";
  const when = lastSync ? " " + syncedAt(lastSync) : "";
  if (status === "reauth") return "Sign in again to refresh this bank." + when;
  if (status === "error") return "Sync failed. Try again in linked banks." + when;
  return syncedAt(lastSync);
}

export function validGoalAmount(raw: string) {
  // The goal entry form supports CAD and USD with up to two decimal places.
  const amount = raw.trim().replace(",", ".");
  return /^\d{1,12}(?:\.\d{1,2})?$/.test(amount) && Number(amount) > 0 ? amount : null;
}

export function syncedAt(value?: string | null) {
  if (!value) return "Sync time unavailable";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Sync time unavailable";
  return `Updated ${date.toLocaleString("en-CA", {
    day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
  })}`;
}

/** A total must disclose a missing, failed or more than day-old sync. */
export function outdated(status?: string, value?: string | null, now = Date.now()) {
  const time = value ? Date.parse(value) : NaN;
  return status !== "active" || !Number.isFinite(time) || now - time >= 24 * 60 * 60 * 1000;
}

export function dayLabel(value: string) {
  const date = new Date(`${value}T12:00:00`);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleDateString("en-CA", { month: "short", day: "numeric", year: "numeric" });
}
