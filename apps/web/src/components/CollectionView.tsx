"use client";

import { useState, type ReactNode } from "react";
import { defaultView, normalizePrompt, matchesLabel, type ViewSpec } from "@woney/api-client";
import { Breakdown, ChartPicker, Prompt } from "./Explore";

function initial(): ViewSpec {
  return { ...defaultView("", 0), chart: "list" };
}

// Snapshot values are shown one currency at a time. Never chart debts as assets.
export function CollectionView<T extends { id: string; currency: string }>({
  items,
  name,
  amount,
  masked,
  children,
}: {
  items: T[];
  name: (row: T) => string;
  amount: (row: T) => string | null;
  masked?: boolean;
  children: (rows: T[]) => ReactNode;
}) {
  const [open, toggle] = useState(false);
  const [view, change] = useState(initial);
  if (masked || items.length === 0) return <>{children(items)}</>;
  const currencies = Array.from(new Set(items.map((r) => r.currency))).filter((c) => c && c !== "XXX");
  const list = items.filter(
    (r) => (!view.currency || view.currency === r.currency) && matchesLabel(name(r), view.query),
  );
  if (view.sort === "largest")
    list.sort((a, b) => Number(amount(b) ?? -Infinity) - Number(amount(a) ?? -Infinity));
  const positive = list.filter((r) => Number(amount(r)) > 0);
  function update(v: ViewSpec) {
    const chart = v.chart === "list" || v.chart === "pie" ? v.chart : "bar";
    change(normalizePrompt(v, {
      ...initial(),
      chart,
      sort: v.sort,
      query: v.query,
      currency: v.currency || (chart !== "list" ? currencies[0] || "" : ""),
    }, false));
  }
  return (
    <>
      <details className="collection-filters" open={open} onToggle={(e) => toggle(e.currentTarget.open)}>
        <summary>Filter or chart</summary>
        {open && (
          <>
            <Prompt
              view={view}
              change={update}
              labels={items.map(name)}
              placeholder={"Try “largest first” or a name in quotes"}
            />
            <div className="choice-row">
              <ChartPicker view={view} change={update} kinds={["list", "bar", "pie"]} />
              <input
                aria-label="Filter by name"
                value={view.query}
                placeholder="Filter by name"
                onChange={(e) => update({ ...view, query: e.target.value })}
              />
              <select
                aria-label="Select currency"
                value={view.currency}
                onChange={(e) => update({ ...view, currency: e.target.value })}
              >
                {view.chart === "list" && <option value="">All currencies</option>}
                {currencies.map((c) => (
                  <option key={c}>{c}</option>
                ))}
              </select>
              <button
                className="text-action"
                aria-pressed={view.sort === "largest"}
                onClick={() => update({ ...view, sort: view.sort === "largest" ? "newest" : "largest" })}
              >
                Largest first
              </button>
              <button className="text-action" onClick={() => change(initial())}>
                Reset
              </button>
            </div>
          </>
        )}
      </details>
      {view.chart !== "list" && view.currency && (
        <div className="tile">
          <p>
            Positive values in {view.currency} · {positive.length} of {list.length} shown
          </p>
          <Breakdown
            data={positive.map((r) => ({ name: name(r), amount: amount(r)! }))}
            currency={view.currency}
            pie={view.chart === "pie"}
          />
        </div>
      )}
      {!list.length ? (
        <p className="muted">
          No matches.{" "}
          <button className="text-action" onClick={() => change(initial())}>
            Reset
          </button>
        </p>
      ) : (
        children(list)
      )}
    </>
  );
}
