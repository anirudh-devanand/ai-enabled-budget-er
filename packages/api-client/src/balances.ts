import type { AccountResponse } from "./types";

type Row = Pick<AccountResponse, "currency" | "balance" | "provider" | "hidden">;

/** The account ledger stores cents (NUMERIC(14,2)). Never add unlike units. */
export function balanceGroups(rows: readonly Row[]) {
  const totals = new Map<string, bigint | null>();
  for (const { balance, currency, provider, hidden } of rows) {
    if (hidden || (provider === "csv" && balance == null)) continue;
    const code = currency || "XXX";
    const match = balance != null && /^(-?)(\d+)(?:\.(\d{1,2}))?$/.exec(String(balance));
    if (!match || code === "XXX") {
      totals.set(code, null);
      continue;
    }
    const cents = BigInt(match[2] + (match[3] ?? "").padEnd(2, "0"));
    const current = totals.get(code);
    if (current !== null) totals.set(code, (current ?? BigInt(0)) + (match[1] ? -cents : cents));
  }
  return Array.from(totals, ([currency, cents]) => {
    if (cents === null) return { currency, amount: null };
    const digits = String(cents).replace("-", "").padStart(3, "0");
    const sign = cents < BigInt(0) ? "-" : "";
    return { currency, amount: sign + digits.slice(0, -2) + "." + digits.slice(-2) };
  });
}
