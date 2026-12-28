"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  analyzeView,
  defaultView,
  merchantLabel,
  normalizePrompt,
  viewSourceText,
  type NamedAmount,
  type TransactionResponse,
  type ViewSpec,
} from "@woney/api-client";
import { api } from "@/lib/api";
import { formatMoney, isInvestment } from "@/lib/ui";
import { useAssistantMode } from "./AIOption";
import { CashFlowChart } from "./charts/CashFlowChart";
import { FlowDiagram } from "./charts/CashFlowSankey";

export type Report = ReturnType<typeof analyzeView>;
const charts = { bar: "Bar", pie: "Pie", line: "Timeline", sankey: "Sankey", list: "List" };
type Kind = keyof typeof charts;
const groups = { category: "Category", merchant: "Merchant", month: "Month", weekday: "Day of week" };

export function Prompt({
  view,
  change,
  labels,
  localOnly = false,
  placeholder = "Uber Eats vs other restaurants last month",
}: {
  view: ViewSpec;
  change: (v: ViewSpec) => void;
  labels: string[];
  localOnly?: boolean;
  placeholder?: string;
}) {
  const [value, edit] = useState("");
  const [busy, wait] = useState(false);
  const [error, fail] = useState("");
  const { settings } = useAssistantMode();
  const ai = !localOnly && !settings?.generated_chat && !!(settings?.enabled && settings?.available);
  const feedback = error || (!busy && !value && viewSourceText(view));
  const latest = useRef(view);
  latest.current = view;
  return (
    <form
      className="view-prompt"
      onSubmit={async (e) => {
        e.preventDefault();
        if (!value.trim() || busy) return;
        wait(true);
        fail("");
        try {
          const next = await api.promptView(value, view, labels, ai);
          if (latest.current !== view)
            return fail("Filters changed. Apply again to use the new selection.");
          if (JSON.stringify(next) === JSON.stringify(view))
            return fail("No view change. Try a chart name, a date range or a label in quotes.");
          change(next);
          edit("");
        } catch (err) {
          fail(err instanceof Error ? err.message : "Check the filters.");
        } finally {
          wait(false);
        }
      }}
    >
      <label>
        <span>{ai ? "Ask Woney" : "Quick filter"}</span>
        <input
          aria-label="Describe this view"
          placeholder={placeholder}
          maxLength={300}
          value={value}
          readOnly={busy}
          onChange={(e) => {
            edit(e.target.value);
            fail("");
          }}
        />
      </label>
      <button className="btn btn-primary" disabled={!value.trim() || busy}>
        {busy ? "Applying…" : "Apply"}
      </button>
      {feedback && <small role="status">{feedback}</small>}
    </form>
  );
}
export function ChartPicker({
  view,
  change,
  kinds = ["bar", "pie", "line", "sankey", "list"],
}: {
  view: ViewSpec;
  change: (v: ViewSpec) => void;
  kinds?: Kind[];
}) {
  return (
    <div className="chart-picker" role="group" aria-label="View type">
      {kinds.map((k) => (
        <button
          type="button"
          key={k}
          aria-pressed={view.chart === k}
          onClick={() => change({ ...view, chart: k })}
        >
          {charts[k]}
        </button>
      ))}
    </div>
  );
}
export function describeView(v: ViewSpec) {
  return [
    v.currency || "All currencies",
    v.from || v.to ? (v.from || "Start") + " – " + (v.to || "today") : "All dates",
    v.query,
    v.compare && "vs " + v.compare,
    v.exclude && "excluding " + v.exclude,
    v.day !== "all" && v.day + "s",
    v.direction !== "all" && v.direction,
    v.min && "min " + v.min,
    v.max && "max " + v.max,
    v.sort !== "newest" && v.sort,
  ]
    .filter(Boolean)
    .join(" · ");
}
export function ViewControls({
  view,
  change,
  reset,
  rows,
  children,
  mixed = false,
  localOnly = false,
  extra = false,
}: {
  view: ViewSpec;
  change: (v: ViewSpec) => void;
  reset: () => void;
  rows: TransactionResponse[];
  children?: ReactNode;
  mixed?: boolean;
  localOnly?: boolean;
  extra?: boolean;
}) {
  const [open, toggle] = useState(false);
  const labels = useMemo(
    () =>
      Array.from(new Set(rows.flatMap((r) => [merchantLabel(r), r.category_name || ""]).filter(Boolean))),
    [rows],
  );
  const currencies = Array.from(
    new Set(["CAD", "USD", view.currency, ...rows.map((r) => r.currency)]),
  ).filter((c) => c && c !== "XXX");
  function update(patch: Partial<ViewSpec>) {
    const next = { ...view, ...patch };
    if (next.chart !== "list" && !next.currency)
      next.currency = currencies.includes(rows[0]?.currency) ? rows[0].currency : "CAD";
    if (!next.query.trim()) next.compare = "";
    change(normalizePrompt(patch, next));
  }
  function field(key: keyof ViewSpec, label: string, type = "text") {
    return (
      <label>
        {label}
        <input
          type={type}
          value={view[key]}
          min={type === "number" ? "0" : undefined}
          step={type === "number" ? ".01" : undefined}
          onChange={(e) => update({ [key]: e.target.value })}
        />
      </label>
    );
  }
  return (
    <div className="report-controls">
      <Prompt view={view} change={update} labels={labels} localOnly={localOnly} />
      <div className="choice-row">
        <ChartPicker view={view} change={update} />
        <select
          aria-label="Report currency"
          value={view.currency}
          onChange={(e) => update({ currency: e.target.value })}
        >
          {mixed && view.chart === "list" && <option value="">All currencies</option>}
          {currencies.map((c) => (
            <option key={c}>{c}</option>
          ))}
        </select>
        {view.chart !== "list" && view.chart !== "line" && !view.compare && (
          <select
            aria-label="Group by"
            value={view.group}
            onChange={(e) => update({ group: e.target.value as ViewSpec["group"] })}
          >
            {Object.entries(groups).map(([k, v]) => (
              <option key={k} value={k}>
                By {v.toLowerCase()}
              </option>
            ))}
          </select>
        )}
        <button className="btn btn-ghost" aria-expanded={open} onClick={() => toggle(!open)}>
          Filters{extra ? " •" : ""}
        </button>
        <button
          className="text-action"
          onClick={() => {
            reset();
            toggle(false);
          }}
        >
          Reset
        </button>
      </div>
      {open && (
        <div className="query-grid">
          {field("query", "Merchant or category")}
          <label>
            Compare with
            <input
              value={view.compare}
              disabled={!view.query.trim()}
              onChange={(e) => update({ compare: e.target.value })}
            />
          </label>
          {field("exclude", "Exclude")}
          {children}
          {field("from", "From", "date")}
          {field("to", "To", "date")}
          <label>
            Days
            <select value={view.day} onChange={(e) => update({ day: e.target.value as ViewSpec["day"] })}>
              <option value="all">All days</option>
              <option value="weekday">Weekdays</option>
              <option value="weekend">Weekends</option>
            </select>
          </label>
          <label>
            Direction
            <select
              value={view.direction}
              onChange={(e) => update({ direction: e.target.value as ViewSpec["direction"] })}
            >
              <option value="all">Money in and out</option>
              <option value="income">Income</option>
              <option value="spending">Spending</option>
            </select>
          </label>
          {field("min", "Minimum amount", "number")}
          {field("max", "Maximum amount", "number")}
          <label>
            Order
            <select
              value={view.sort}
              onChange={(e) => update({ sort: e.target.value as ViewSpec["sort"] })}
            >
              <option value="newest">Newest</option>
              <option value="oldest">Oldest</option>
              <option value="largest">Largest first</option>
            </select>
          </label>
        </div>
      )}
      <p className="scope-line">
        {describeView(view)}
        {view.compare ? " · Overlaps count in the first group." : ""}
      </p>
      {((view.from && view.to && view.from > view.to) ||
        (view.min && view.max && +view.min > +view.max)) && (
        <p role="alert">The end of the range must follow the start.</p>
      )}
    </div>
  );
}

const colors = ["#146c55", "#d9aa53", "#6499b4", "#ac705e", "#868968", "#88719d", "#57747b", "#bcb3a3"];
export function Breakdown({
  data,
  currency,
  pie = false,
}: {
  data: NamedAmount[];
  currency: string;
  pie?: boolean;
}) {
  const cents = (r: NamedAmount) => Math.round(+r.amount * 100);
  const total = data.reduce((a, b) => a + cents(b), 0);
  const max = data.reduce((a, b) => Math.max(a, cents(b)), 1);
  const [all, expand] = useState(false);
  if (total <= 0) return <p className="muted">No amounts in this view.</p>;
  const slices =
    data.length <= 8
      ? data
      : [
          ...data.slice(0, 7),
          { name: "Other", amount: String(data.slice(7).reduce((a, b) => a + cents(b), 0) / 100) },
        ];
  let angle = 0;
  const stops = slices.map((r, i) => {
    const start = angle;
    angle += (360 * cents(r)) / total;
    return colors[i] + " " + start + "deg " + angle + "deg";
  });
  return (
    <div className={pie ? "distribution" : "allocation"}>
      {pie && (
        <div
          className="wheel"
          style={{ background: "conic-gradient(" + stops.join(",") + ")" }}
          aria-hidden
        >
          <span>{formatMoney(total / 100, currency)}</span>
        </div>
      )}
      <div>
        {(pie && !all ? slices : all ? data : data.slice(0, 10)).map((r, i) => (
          <div className="measure" key={i}>
            <span>
              {pie && <i style={{ background: colors[Math.min(i, 7)] }} />}
              {r.name}
            </span>
            <b>{formatMoney(r.amount, currency)}</b>
            {pie ? (
              <small>{((100 * cents(r)) / total).toFixed(1)}%</small>
            ) : (
              <progress aria-label={r.name} max={max} value={Math.max(0, cents(r))} />
            )}
          </div>
        ))}
        {data.length > (pie ? 8 : 10) && (
          <button className="text-action" onClick={() => expand(!all)}>
            {all ? "Show less" : "View all " + data.length}
          </button>
        )}
      </div>
    </div>
  );
}

export function ReportBody({
  view,
  data,
  summary = true,
  list = true,
  graph,
}: {
  view: ViewSpec;
  graph?: ReactNode;
  data: Report;
  summary?: boolean;
  list?: boolean;
}) {
  const { sankey, flow, income, spending, items } = data;
  const money = (a: number) => formatMoney(a, view.currency);
  const [limit, setLimit] = useState(40);
  if (!items.length)
    return (
      graph || (
        <div className="empty-state">No matching activity. Try another period, currency or filter.</div>
      )
    );
  return (
    <>
      {summary && view.currency && (
        <div className="insight-summary" aria-live="polite">
          {[
            ["Income", sankey.income_total],
            ["Spending", sankey.spending_total],
            ["Net", sankey.net],
          ].map(([name, value]) => (
            <div className="insight-stat" key={name}>
              <div className="label">{name}</div>
              <div className="amount">{money(Number(value))}</div>
            </div>
          ))}
        </div>
      )}
      {view.chart === "list" ? (
        list && (
          <div className="list-card">
            {items.slice(0, limit).map((t) => (
              <div key={t.id} className="book-row">
                <span>
                  {merchantLabel(t)}
                  <small>
                    {t.date} · {t.category_name || "Uncategorized"}
                  </small>
                </span>
                <b>{formatMoney(t.amount, t.currency)}</b>
              </div>
            ))}
            {items.length > limit && (
              <button className="btn btn-ghost" onClick={() => setLimit(limit + 40)}>
                Show more
              </button>
            )}
          </div>
        )
      ) : view.chart === "sankey" ? (
        (graph ??
        (sankey.income_total || sankey.spending_total ? (
          <FlowDiagram data={sankey} period={describeView(view)} />
        ) : (
          <p>No cash flow.</p>
        )))
      ) : view.chart === "line" ? (
        <CashFlowChart data={flow} />
      ) : (
        <div className="breakdowns">
          {[spending, income].map(
            (a, i) =>
              !!a.length && (
                <section key={i}>
                  <h2>
                    {i ? "Income" : "Spending"}{" "}
                    {view.compare ? "comparison" : "by " + groups[view.group].toLowerCase()}
                  </h2>
                  <Breakdown data={a} currency={view.currency} pie={view.chart === "pie"} />
                </section>
              ),
          )}
        </div>
      )}
      {view.chart !== "list" && (
        <details className="figures">
          <summary>
            View chart data in {view.currency} · {items.length} transactions
          </summary>
          <table>
            <caption>Daily cash flow</caption>
            <thead>
              <tr>
                <th>Date</th>
                <th>Income</th>
                <th>Spending</th>
              </tr>
            </thead>
            <tbody>
              {flow.map((r) => (
                <tr key={r.date}>
                  <th scope="row">{r.date}</th>
                  <td>{money(+r.income)}</td>
                  <td>{money(+r.spending)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {[spending, income].map((a, i) => (
            <table key={i}>
              <caption>{i ? "Income" : "Spending"}</caption>
              <tbody>
                {a.map((r) => (
                  <tr key={r.name}>
                    <th scope="row">{r.name}</th>
                    <td>{money(+r.amount)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ))}
        </details>
      )}
    </>
  );
}

export async function reportRows(hid: string, accountId?: string) {
  const [rows, accounts] = await Promise.all([
    api.listAllTransactions(hid, { accountId }),
    api.listAccounts(hid, true),
  ]);
  const eligible = new Set(accounts.filter((a) => !isInvestment(a)).map((a) => a.id));
  return rows.filter((r) => eligible.has(r.account_id));
}

export function InlineReport({
  householdId,
  accountId,
  currency,
  source,
}: {
  householdId: string;
  accountId?: string;
  currency?: string;
  source?: unknown;
}) {
  const [open, toggle] = useState(false);
  const [rows, set] = useState<TransactionResponse[]>();
  const [error, fail] = useState(false);
  const [view, change] = useState(() => defaultView(currency || "CAD"));
  useEffect(() => {
    if (!open) return;
    let current = true;
    set(undefined);
    fail(false);
    reportRows(householdId, accountId)
      .then((r) => {
        if (current) set(r);
      })
      .catch(() => {
        if (current) fail(true);
      });
    return () => {
      current = false;
    };
  }, [open, householdId, accountId, source]);
  return (
    <section className="inline-report">
      <button className="text-action" aria-expanded={open} onClick={() => toggle(!open)}>
        {open ? "Close report" : "Explore cash flow  ↗"}
      </button>
      {open &&
        (error ? (
          <p role="alert">
            Couldn’t load activity. <Link href="/transactions">Open Activity</Link>
          </p>
        ) : !rows ? (
          <p role="status">Loading activity…</p>
        ) : (
          <div className="tile">
            <ViewControls
              rows={rows}
              view={view}
              change={change}
              reset={() => change(defaultView(currency))}
            />
            <ReportBody view={view} data={analyzeView(rows, view)} />
          </div>
        ))}
    </section>
  );
}
