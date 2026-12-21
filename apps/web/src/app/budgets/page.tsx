"use client";

import { PlanHeader, PlanView, initialPlan } from "@/components/PlanView";
import { matchesLabel } from "@woney/api-client";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type { BudgetDetailResponse, BudgetResponse, CategoryResponse } from "@woney/api-client";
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
  const [view, change] = useState(() => initialPlan("CAD"));
  const [versions, setVersions] = useState<BudgetResponse[]>([]);
  const [selected, choose] = useState("");
  const [category, pick] = useState("");
  const [editing, edit] = useState(false);
  const [target, setTarget] = useState("");
  const currency = view.currency;
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);

  const version = useRef(0);
  const load = useCallback(async () => {
    const current = ++version.current;
    setReady(false);
    setError("");
    try {
      const households = await api.listHouseholds();
      const hid = households[0]?.id;
      if (!hid) throw new Error("No household");
      const [budgets, cats] = await Promise.all([api.listBudgets(hid), api.listCategories(hid)]);
      const list = budgets.filter((b) => b.currency === currency).reverse();
      const match = list.find((b) => b.id === selected) ?? list[0];
      const detail = match ? await api.getBudget(match.id) : null;
      if (version.current !== current) return;
      if (detail && detail.currency !== currency) throw new Error("Wrong currency");
      setHouseholdId(hid);
      setCatNames(Object.fromEntries(cats.map((c: CategoryResponse) => [c.id, c.name])));
      setVersions(list);
      setBudget(detail);
    } catch (err) {
      if (version.current !== current) return;
      if (isUnauthorized(err)) router.replace("/login");
      else setError(userFacingError(err, "Could not refresh your budgets."));
    } finally {
      if (version.current === current) setReady(true);
    }
  }, [currency, selected, router]);

  useEffect(() => {
    void load();
    return () => {
      version.current++;
    };
  }, [load]);

  async function propose() {
    if (!householdId || busy) return;
    setError("");
    setBusy(true);
    try {
      const created = await api.createBudget(householdId, {
        propose: true,
        currency,
        name: "Suggested budget",
      });
      choose(created.id);
      setBudget(null);
      pick("");
      setTarget("");
      edit(false);
      change(initialPlan(currency));
    } catch (err) {
      setError(userFacingError(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveTarget() {
    if (busy || !householdId || !category || !target) return;
    setBusy(true);
    setError("");
    try {
      const active = budget || (await api.createBudget(householdId, { currency }));
      if (!budget) setBudget(await api.getBudget(active.id));
      await api.setBudgetTarget(
        active.id,
        category,
        target,
        budget?.categories.find((c) => c.category_id === category)?.rollover,
      );
      setBudget(await api.getBudget(active.id));
      setTarget("");
      pick("");
      edit(false);
      change(initialPlan(currency));
    } catch (err) {
      setError(userFacingError(err, "Couldn’t update that target. Refresh to check your budget."));
    } finally {
      setBusy(false);
    }
  }
  const list = (budget?.categories ?? []).filter(
    (c) =>
      matchesLabel(catNames[c.category_id] || "Category", view.query) &&
      (!view.status || Number(c.remaining) < 0),
  );
  if (view.sort === "largest") list.sort((a, b) => +b.target - +a.target);
  const groups = list.map((c) => ({
    name: catNames[c.category_id] || "Category",
    amount: c.target,
    currency,
  }));
  const sum = (key: "target" | "actual") =>
    list.reduce((acc, c) => acc + Math.round(Number(c[key]) * 100), 0);
  return (
    <AppShell householdId={householdId} onRefresh={load}>
      <PlanHeader>
        <div className="page-actions">
          <select
            aria-label="Budget currency"
            value={currency}
            disabled={busy || !ready}
            onChange={(e) => {
              setBudget(null);
              setVersions([]);
              choose("");
              edit(false);
              change(initialPlan(e.target.value));
              pick("");
              setTarget("");
            }}
          >
            <option>CAD</option>
            <option>USD</option>
          </select>
          {versions.length > 1 && (
            <select
              aria-label="Budget version"
              value={budget?.id ?? ""}
              disabled={!ready || busy}
              onChange={(e) => {
                choose(e.target.value);
                pick("");
                setTarget("");
                edit(false);
                change(initialPlan(currency));
              }}
            >
              {versions.map((b, i) => (
                <option key={b.id} value={b.id}>
                  {b.name} · {versions.length - i}
                </option>
              ))}
            </select>
          )}
          <button
            type="button"
            className="btn btn-primary"
            onClick={propose}
            disabled={busy || !ready || !householdId}
          >
            {busy ? "Working…" : "Propose from history"}
          </button>
        </div>
        {budget && (
          <button
            type="button"
            className="btn btn-ghost"
            aria-expanded={editing}
            disabled={!ready || busy}
            onClick={() => edit(!editing)}
          >
            {editing ? "Close" : "Edit targets"}
          </button>
        )}
      </PlanHeader>
      {ready && (!budget || editing) && (
        <form
          className="choice-row target-form"
          onSubmit={(e) => {
            e.preventDefault();
            void saveTarget();
          }}
        >
          <select
            required
            aria-label="Target category"
            value={category}
            disabled={busy || !ready}
            onChange={(e) => {
              pick(e.target.value);
              setTarget(budget?.categories.find((c) => c.category_id === e.target.value)?.target ?? "");
            }}
          >
            <option value="">Choose a category</option>
            {Object.entries(catNames).map(([id, n]) => (
              <option key={id} value={id}>
                {n}
              </option>
            ))}
          </select>
          <input
            aria-label="Monthly target"
            required
            type="number"
            step=".01"
            min=".01"
            placeholder={"Monthly target · " + currency}
            value={target}
            onChange={(e) => setTarget(e.target.value)}
          />
          <button className="btn btn-ghost" disabled={busy || !category || !target}>
            Set target
          </button>
        </form>
      )}
      {error && (
        <p role="alert" className="error">
          {error}{" "}
          <button className="btn btn-ghost" onClick={load}>
            Refresh
          </button>
        </p>
      )}
      {!ready ? (
        <BudgetsSkeleton />
      ) : !budget && error ? null : !budget ? (
        <FadeIn>
          <div className="tile">
            <h2>No budget yet</h2>
            <div className="hint" style={{ marginTop: 10 }}>
              Set your first category target above or use your recent spending to propose a budget.
            </div>
          </div>
        </FadeIn>
      ) : (
        <FadeIn>
          <PlanView
            view={view}
            change={(v) => {
              if (busy) return;
              if (v.currency !== currency) {
                setBudget(null);
                setVersions([]);
                choose("");
                edit(false);
                pick("");
                setTarget("");
              }
              change(v);
            }}
            labels={Object.values(catNames)}
            groups={{ [currency]: groups }}
            totals={list.length ? [{ currency, target: sum("target"), current: sum("actual") }] : []}
          />
          <p className="muted" style={{ marginTop: 0 }}>
            {budget.name} · {budget.mode}
            {budget.period_start ? ` · ${budget.period_start} → ${budget.period_end}` : ""}
          </p>
          <Stagger className="list-card">
            {list.map((c) => {
              const name = catNames[c.category_id] ?? "Category";
              const over = Number(c.remaining) < 0;
              return (
                <StaggerItem key={c.category_id}>
                  <div className="txn-row">
                    <CategoryIcon name={name} />
                    <div className="txn-meta">
                      <div className="name">{name}</div>
                      <progress
                        aria-label={name}
                        max={Math.max(1, Number(c.target))}
                        value={Math.max(0, Number(c.actual))}
                      />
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
            {list.length === 0 && (
              <p style={{ padding: 24 }} className="muted">
                No matching targets. Reset filters or set a target above.
              </p>
            )}
          </Stagger>
        </FadeIn>
      )}
    </AppShell>
  );
}
