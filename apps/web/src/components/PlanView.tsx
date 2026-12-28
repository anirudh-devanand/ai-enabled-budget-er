"use client";

import Link from "next/link";
import { defaultView, normalizePrompt, type NamedAmount, type ViewSpec } from "@woney/api-client";
import { Breakdown, ChartPicker, Prompt } from "./Explore";
import { formatMoney } from "@/lib/ui";

export const initialPlan = (currency = ""): ViewSpec => ({ ...defaultView(currency, 0), chart: "list" });

export function PlanHeader({ goals = false, children }: { goals?: boolean; children?: React.ReactNode }) {
  return (
    <div className="page-header plan-header">
      <div>
        <h1>Plan</h1>
        <nav aria-label="Planning">
          <Link href="/plan" aria-current={!goals ? "page" : undefined}>
            Monthly budget
          </Link>
          <Link href="/goals" aria-current={goals ? "page" : undefined}>
            Goals
          </Link>
        </nav>
      </div>
      {children}
    </div>
  );
}

export function PlanView({
  goals = false,
  view,
  change,
  labels,
  groups,
  totals,
}: {
  goals?: boolean;
  view: ViewSpec;
  change: (v: ViewSpec) => void;
  labels: string[];
  groups: Record<string, NamedAmount[]>;
  totals: { currency: string; target: number; current: number; planned?: number }[];
}) {
  const filters = goals
    ? [
        ["active", "Active"],
        ["behind", "Behind"],
        ["high", "High priority"],
        ["completed", "Completed"],
        ["paused", "Paused"],
      ]
    : [["over", "Over budget"]];
  function update(v: ViewSpec) {
    change(normalizePrompt(v, {
      ...initialPlan(v.currency),
      query: v.query,
      status: filters.some((f) => f[0] === v.status) ? v.status : "",
      chart: v.chart === "list" || v.chart === "pie" ? v.chart : "bar",
      sort: v.sort,
    }, false));
  }
  return (
    <section className="plan-view">
      {totals.map(({ currency, target, current, planned }) => {
        const left = target - current;
        const unassigned = !view.query && !view.status && planned != null ? planned - target : 0;
        return (
          <section key={currency} className="tile plan-total">
            <div>
              <div>
                <span>
                  {view.query || view.status ? "Filtered · " : ""}
                  {goals ? "Remaining to fund" : left < 0 ? "Over budget" : unassigned ? "Left in targets" : "Left to spend"}
                </span>
                <strong>{formatMoney(Math.abs(left) / 100, currency)}</strong>
              </div>
              <span>
                {formatMoney(current / 100, currency)} {goals ? "saved" : "spent"} of{" "}
                {formatMoney(target / 100, currency)}
              </span>
            </div>
            <progress
              aria-label={goals ? "Goal progress" : "Budget used"}
              max={Math.max(1, target)}
              value={Math.max(0, current)}
            />
            {unassigned > 0 && planned != null && (
              <p className="muted">
                {formatMoney(unassigned / 100, currency)} unassigned from {formatMoney(planned / 100, currency)}
              </p>
            )}
            {view.chart !== "list" && (
              <>
                <h2>{goals ? "Goal targets" : "Budget allocation"}</h2>
                <Breakdown data={groups[currency]} currency={currency} pie={view.chart === "pie"} />
              </>
            )}
          </section>
        );
      })}
      <Prompt
        view={view}
        change={update}
        placeholder={goals ? "Show high priority goals as bars" : "Show over budget categories as a list"}
        labels={labels}
      />
      <div className="choice-row">
        <ChartPicker view={view} change={update} kinds={["list", "bar", "pie"]} />
        <input
          placeholder={goals ? "Find a goal" : "Find a category"}
          aria-label="Filter plan"
          value={view.query}
          onChange={(e) => update({ ...view, query: e.target.value })}
        />
        <select
          value={view.status}
          aria-label="Progress"
          onChange={(e) => update({ ...view, status: e.target.value })}
        >
          <option value="">All progress</option>
          {filters.map(([v, l]) => (
            <option key={v} value={v}>
              {l}
            </option>
          ))}
        </select>
        {goals && (
          <select
            aria-label="Filter goals by currency"
            value={view.currency}
            onChange={(e) => update({ ...view, currency: e.target.value })}
          >
            <option value="">All currencies</option>
            <option>CAD</option>
            <option>USD</option>
          </select>
        )}
        <button className="text-action" onClick={() => change(initialPlan(goals ? "" : view.currency))}>
          Reset
        </button>
      </div>
    </section>
  );
}
