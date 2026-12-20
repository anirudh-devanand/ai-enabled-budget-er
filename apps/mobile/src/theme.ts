/** A missing balance and an unrecognised currency must never look like zero CAD. */
export function money(amount: string | number | null | undefined, currency: string): string {
  const code = currency?.trim().toUpperCase();
  if (!code || !/^[A-Z]{3}$/.test(code) || code === "XXX") return "Currency unavailable";
  if (amount == null || !String(amount).trim() || !Number.isFinite(Number(amount))) {
    return "Unavailable";
  }
  return new Intl.NumberFormat("en-CA", {
    style: "currency",
    currency: code,
    currencyDisplay: "code",
  }).format(Number(amount));
}

export const colors = {
  bg: "#F5F4F1",
  sand: "#E7DAC4",
  card: "#FFFFFF",
  border: "#E7E4DE",
  borderStrong: "#8E8B84",
  text: "#22221F",
  muted: "#625F57",
  accent: "#1C1C1A",
  accentSoft: "#EDEAE4",
  mint: "#F2ECD9",
  gold: "#D5AB55",
  warning: "#814907",
  danger: "#A02D32",
  dangerSoft: "#FFF1EE",
  positive: "#11624D",
};

export type CategoryKey =
  | "income"
  | "transfers"
  | "groceries"
  | "dining"
  | "transport"
  | "housing"
  | "utilities"
  | "subscriptions"
  | "shopping"
  | "health"
  | "entertainment"
  | "travel"
  | "fees"
  | "other";

export const CATEGORY_META: Record<
  string,
  { key: CategoryKey; bg: string; match: RegExp }
> = {
  income: { key: "income", bg: "#BDEAD2", match: /income/i },
  transfers: { key: "transfers", bg: "#DDEBF4", match: /transfer/i },
  groceries: { key: "groceries", bg: "#E1F2E0", match: /grocer/i },
  dining: { key: "dining", bg: "#f2ebe0", match: /dining|takeout|food/i },
  transport: { key: "transport", bg: "#DBEDE8", match: /transport|transit|gas/i },
  housing: { key: "housing", bg: "#E2EAF6", match: /housing|rent|mortgage/i },
  utilities: { key: "utilities", bg: "#efe9d8", match: /utilit|bill/i },
  subscriptions: { key: "subscriptions", bg: "#ebe6df", match: /subscription/i },
  shopping: { key: "shopping", bg: "#f1e8e4", match: /shop/i },
  health: { key: "health", bg: "#e8efe9", match: /health|fitness|pharm/i },
  entertainment: { key: "entertainment", bg: "#f0e6ea", match: /entertain/i },
  travel: { key: "travel", bg: "#e6ecf2", match: /travel|flight|hotel/i },
  fees: { key: "fees", bg: "#f3e4e4", match: /fee|charge/i },
  other: { key: "other", bg: "#eeeae3", match: /other|uncategor/i },
};

export function categoryMeta(nameOrSlug?: string | null) {
  if (!nameOrSlug) return CATEGORY_META.other;
  const key = Object.keys(CATEGORY_META).find((k) => CATEGORY_META[k].match.test(nameOrSlug));
  return key ? CATEGORY_META[key] : CATEGORY_META.other;
}

export function passwordScore(password: string): {
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
  checks: { id: string; label: string; ok: boolean }[];
} {
  const checks = [
    { id: "len", label: "At least 10 characters", ok: password.length >= 10 },
    { id: "upper", label: "One uppercase letter", ok: /[A-Z]/.test(password) },
    { id: "lower", label: "One lowercase letter", ok: /[a-z]/.test(password) },
    {
      id: "numsym",
      label: "A number or symbol",
      ok: /[0-9]/.test(password) || /[^A-Za-z0-9]/.test(password),
    },
  ];
  const passed = checks.filter((c) => c.ok).length;
  const score = Math.min(4, passed) as 0 | 1 | 2 | 3 | 4;
  const label =
    score <= 1 ? "Weak" : score === 2 ? "Fair" : score === 3 ? "Good" : "Strong";
  return { score, label, checks };
}
