"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BudgetDetailResponse, CategoryResponse } from "@woney/api-client";
import { FadeIn, Stagger, StaggerItem } from "@/components/MotionEnter";
import { BudgetsSkeleton } from "@/components/Skeleton";
import { AppShell, CategoryIcon } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { formatMoney } from "@/lib/ui";

export default function BudgetsPage() {
  const router = useRouter();
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const [budget, setBudget] = useState<BudgetDetailResponse | null>(null);
  const [catNames, setCatNames] = useState<Record<string, string>>({});
  const [currency, setCurrency] = useState("CAD");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);

  const version = useRef(0);
  const load = useCallback(async () => {
    const current = ++version.current;
    setReady(false);
    setError("");
    try {
      const [households, cats] = await Promise.all([api.listHouseholds(), api.listCategories()]);
      const hid = households[0]?.id;
      if (!hid) throw new Error("No household");
      const budgets = await api.listBudgets(hid);
      const match = budgets.find(b => b.currency === currency);
      const detail = match ? await api.getBudget(match.id) : null;
      if (version.current !== current) return;
      if (detail && detail.currency !== currency) throw new Error("Wrong currency");
      setHouseholdId(hid);
      setCatNames(Object.fromEntries(cats.map((c: CategoryResponse) => [c.id, c.name])));
      setBudget(detail);
    } catch (err) {
      if (version.current !== current) return;
      if (isUnauthorized(err)) router.replace("/login");
      else setError(userFacingError(err, "Could not refresh your budgets."));
    } finally {
      if (version.current === current) setReady(true);
    }
  }, [currency, router]);

  useEffect(() => {
    void load();
    return () => { version.current++; };
  }, [load]);

  async function propose() {
    if (!householdId || busy) return;
    setError("");
    setBusy(true);
    try {
      const created = await api.createBudget(householdId, {
        propose: true, currency,
        name: "Suggested budget",
      });
      setBudget(await api.getBudget(created.id));
    } catch (err) {
      setError(userFacingError(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <AppShell householdId={householdId} onRefresh={load}>
      <div className="page-header">
        <div>
          <h1>Budgets</h1>
          <p>Set monthly targets from your spending history. Brokerage activity is excluded.</p>
        </div>
        <div className="page-actions">
          <select aria-label="Budget currency" value={currency} disabled={busy || !ready}
            onChange={e => { setBudget(null); setCurrency(e.target.value); }}>
            <option>CAD</option><option>USD</option>
          </select>
          <button type="button" className="btn btn-primary" onClick={propose} disabled={busy || !ready || !householdId}>
            {busy ? "Working…" : "Propose from history"}
          </button>
        </div>
      </div>

      {error && <p role="alert" className="error">{error} <button className="btn btn-ghost" onClick={load}>Refresh</button></p>}
      {!ready ? (
        <BudgetsSkeleton />
      ) : !budget && error ? null : !budget ? (
        <FadeIn>
          <div className="tile">
            <h2>No budget yet</h2>
            <div className="hint" style={{ marginTop: 10 }}>
              Choose a currency, then propose a budget from your recent spending.
            </div>
          </div>
        </FadeIn>
      ) : (
        <FadeIn>
          <p className="muted" style={{ marginTop: 0 }}>
            {budget.name} · {budget.mode}
            {budget.period_start ? ` · ${budget.period_start} → ${budget.period_end}` : ""}
          </p>
          <Stagger className="list-card">
            {budget.categories.map((c) => {
              const name = catNames[c.category_id] ?? "Category";
              const over = Number(c.remaining) < 0;
              return (
                <StaggerItem key={c.category_id}>
                  <div className="txn-row">
                    <CategoryIcon name={name} />
                    <div className="txn-meta">
                      <div className="name">{name}</div>
                      <div className="sub">
                        {formatMoney(c.actual, budget.currency)} of {formatMoney(c.target, budget.currency)}
                      </div>
                    </div>
                    <span className={`badge${over ? " badge-warn" : ""}`}>
                      {over ? "Over" : `${formatMoney(c.remaining, budget.currency)} left`}
                    </span>
                  </div>
                </StaggerItem>
              );
            })}
            {budget.categories.length === 0 && (
              <p style={{ padding: 24 }} className="muted">
                No category targets yet.
              </p>
            )}
          </Stagger>
        </FadeIn>
      )}
    </AppShell>
  );
}
