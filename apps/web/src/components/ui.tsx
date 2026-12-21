"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import { AnimatedToast } from "@/components/AnimatedToast";
import { BankReauthPrompt } from "@/components/BankReauthPrompt";
import { CategoryIcon } from "@/components/CategoryChip";
import { Wordmark } from "./Wordmark";
import { ThemeToggle } from "@/components/ThemeToggle";
import { api } from "@/lib/api";
import {
  getBankSyncState,
  subscribeBankSync,
  syncMyBanks,
  type BankSyncState,
} from "@/lib/bankSync";
import { passwordScore } from "@/lib/ui";

export { CategoryIcon };

const PAGE_EASE = [0.22, 1, 0.36, 1] as const;

const paths = [
  "M3 10 12 3l9 7v11H3zM9 21v-7h6v7",
  "M4 6h16M4 12h16M4 18h10",
  "M4 20v-6m7 6V9m7 11V4",
  "M3 6h17v14H3zM3 6l14-3v3m3 5h-6v4h6",
  "M20 12a8 8 0 1 1-8-8m0 5a3 3 0 1 0 3 3m-3 0 9-9m-1 0h-4v4h4V3",
  "M4 4h16v13H9l-5 4zM8 9h8m-8 4h4",
  "M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21a8 7 0 0 1 16 0",
];

const LINKS = [
  { href: "/dashboard", label: "Home" },
  { href: "/transactions", label: "Activity" },
  { href: "/insights", label: "Insights" },
  { href: "/plan", label: "Plan" },
  { href: "/assistant", label: "Assistant" },
];

export function AppShell({
  children,
  householdId: _householdId,
  onRefresh,
}: {
  children: React.ReactNode;
  householdId?: string | null;
  /** Re-fetch page data after a bank sync completes. */
  onRefresh?: () => void | Promise<void>;
}) {
  const pathname = usePathname();
  const router = useRouter();
  const reduceMotion = useReducedMotion();
  const activeLink = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    const item = activeLink.current;
    const menu = item?.parentElement;
    if (item && menu && menu.scrollWidth > menu.clientWidth) {
      menu.scrollLeft = Math.max(0, item.offsetLeft - 44);
    }
  }, [pathname]);
  const [syncing, setSyncing] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [mfaEnabled, setMfaEnabled] = useState<boolean | null>(null);
  const [reauthRequired, setReauthRequired] = useState<BankSyncState["reauthRequired"]>([]);

  useEffect(() => {
    let cancelled = false;
    api
      .me()
      .then((u) => {
        if (!cancelled) setMfaEnabled(u.mfa_enabled);
      })
      .catch(() => {
        if (!cancelled) setMfaEnabled(null);
      });
    return () => {
      cancelled = true;
    };
  }, [pathname]);

  useEffect(() => {
    // Preserve in-flight login sync so we refresh when it finishes.
    let wasSyncing = getBankSyncState().syncing;
    setSyncing(wasSyncing);
    setReauthRequired(getBankSyncState().reauthRequired);
    return subscribeBankSync((state) => {
      setSyncing(state.syncing);
      setReauthRequired(state.reauthRequired);
      if (wasSyncing && !state.syncing && onRefresh) {
        void Promise.resolve(onRefresh()).catch(() => undefined);
      }
      wasSyncing = state.syncing;
    });
  }, [onRefresh]);

  async function logout() {
    await api.logout();
    router.replace("/login");
  }

  async function handleRefresh() {
    setToast(null);
    if (mfaEnabled === false) {
      setToast("Turn on MFA in Account before syncing banks");
      setTimeout(() => setToast(null), 3200);
      return;
    }
    try {
      const result = await syncMyBanks({ force: true });
      if (result.reauthRequired.length > 0) {
        // Modal is driven by bankSync state — avoid a cryptic toast.
        setToast(null);
      } else if (result.failed > 0) {
        setToast(`Synced ${result.synced}, ${result.failed} failed`);
      } else if (result.synced === 0 && result.skipped === 0) {
        setToast("No banks to sync");
      } else if (!result.deduped) {
        setToast("Accounts refreshed");
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : "";
      if (/mfa_required/i.test(detail)) {
        setToast("Turn on MFA in Account before syncing banks");
      } else {
        setToast("Could not sync banks. Please try again.");
      }
    } finally {
      setTimeout(() => setToast(null), 2800);
    }
  }

  return (
    <div className="app-frame">
      <aside className="app-nav">
        <Wordmark href="/dashboard"/>
        <nav aria-label="Account navigation">
          {LINKS.map((l, i) => {
            const active =
              (l.href === "/plan" && ["/goals","/budgets"].includes(pathname)) || pathname === l.href || Boolean(pathname?.startsWith(l.href + "/"));
            return (
              <Link
                key={l.href}
                href={l.href}
                className={`nav-link${active ? " active" : ""}`}
                aria-current={active ? "page" : undefined}
                ref={active ? activeLink : undefined}
              >
                <svg viewBox="0 0 24 24" width="21" height="21" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" fill="none" aria-hidden><path d={paths[l.href==="/assistant"?5:i]}/></svg>
                <span className="nav-link-label">{l.label}</span>
              </Link>
            );
          })}
        </nav>
        <div className="nav-footer">
          <ThemeToggle />
          <button type="button" className="btn btn-ghost btn-block" onClick={logout}>
            Sign out
          </button>
        </div>
      </aside>
      <main className="app-main">
        <div className="app-chrome-bar">
          <button
            type="button"
            className={`btn btn-ghost refresh-accounts btn-icon${syncing ? " is-spinning" : ""}`}
            onClick={handleRefresh}
            disabled={syncing}
            aria-label={syncing ? "Syncing banks" : "Refresh bank data"}
            title={syncing ? "Syncing…" : "Refresh banks"}
          >
            <RefreshIcon /><span>{syncing ? "Refreshing…" : "Refresh"}</span>
          </button>
          <Link className="profile-link" href="/account" aria-label="Account" title="Account and settings" aria-current={pathname==="/account"?"page":undefined}>
            <svg width="21" height="21" strokeWidth="1.7" viewBox="0 0 24 24" stroke="currentColor" fill="none" aria-hidden><path d={paths[6]}/></svg>
          </Link>
        </div>
        {mfaEnabled === false && (
          <div className="security-banner" role="status">
            Turn on multi-factor authentication to link a bank.{" "}
            <Link href="/account#security">Account → Security</Link>
          </div>
        )}
        <AnimatedToast message={toast} className="app-chrome-toast" />
        <motion.div
          key={pathname}
          className="app-page"
          initial={false}
          animate={{ opacity: 1 }}
          transition={{ duration: reduceMotion ? 0 : 0.2, ease: PAGE_EASE }}
        >
          {children}
        </motion.div>
      </main>
      <BankReauthPrompt targets={reauthRequired} />
    </div>
  );
}

function RefreshIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" aria-hidden>
      <path
        d="M21 12a9 9 0 1 1-2.64-6.36"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
      <path
        d="M21 3v6h-6"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

export function PasswordStrength({ password }: { password: string }) {
  const reduce = useReducedMotion();
  const { score, label, checks } = passwordScore(password);
  if (!password) return null;
  return (
    <motion.div
      className="pw-meter"
      initial={reduce ? false : { opacity: 0, y: 4 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: reduce ? 0 : 0.22, ease: PAGE_EASE }}
    >
      <div className="pw-meter-bars" data-score={score}>
        {[1, 2, 3, 4].map((i) => (
          <motion.span
            key={i}
            className={i <= score ? "on" : ""}
            animate={
              reduce
                ? undefined
                : i <= score
                  ? { scaleY: [0.85, 1], opacity: [0.7, 1] }
                  : { scaleY: 1, opacity: 1 }
            }
            transition={{ duration: reduce ? 0 : 0.18, ease: PAGE_EASE }}
          />
        ))}
      </div>
      <div className="pw-meter-label">
        Strength: <strong>{label}</strong>
      </div>
      <ul className="pw-checks">
        {checks.map((c) => (
          <li key={c.id} className={c.ok ? "ok" : ""}>
            {c.ok ? "✓" : "○"} {c.label}
          </li>
        ))}
      </ul>
    </motion.div>
  );
}

export function FilterBar({
  children,
}: {
  children: React.ReactNode;
}) {
  return <div className="filter-bar">{children}</div>;
}
