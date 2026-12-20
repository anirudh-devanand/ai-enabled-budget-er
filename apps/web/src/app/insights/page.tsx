"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  CashFlowPoint,
  NamedAmount,
  NetWorthResponse,
  PeriodSummary,
} from "@woney/api-client";
import { CashFlowSankey } from "@/components/charts/CashFlowSankey";
import { CashFlowChart } from "@/components/charts/CashFlowChart";
import { CategoryBars } from "@/components/charts/CategoryBars";
import { CategoryPieModal } from "@/components/charts/CategoryPieModal";
import { chartColors } from "@/components/charts/chartTheme";
import { FadeIn } from "@/components/MotionEnter";
import { Segmented } from "@/components/Segmented";
import { InsightsSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { formatMoney } from "@/lib/ui";

const RANGES = [30, 90, 365] as const;
type RangeDays = (typeof RANGES)[number];

export default function InsightsPage() {
  const router = useRouter();
  const [householdId, setHouseholdId] = useState<string | null>(null);
  const latest = useRef(0);
  const [view, setView] = useState<"timeline" | "sankey">("timeline");
  const [currency, setCurrency] = useState("CAD");
  const [days, setDays] = useState<RangeDays>(30);
  const [netWorth, setNetWorth] = useState<NetWorthResponse | null>(null);
  const [summary, setSummary] = useState<PeriodSummary | null>(null);
  const [cashFlow, setCashFlow] = useState<CashFlowPoint[]>([]);
  const [spending, setSpending] = useState<NamedAmount[]>([]);
  const [income, setIncome] = useState<NamedAmount[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pieOpen, setPieOpen] = useState(false);
  const colors = chartColors();

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get("view") === "sankey") setView("sankey");
    const code = params.get("currency");
    if (code && /^[A-Z]{3}$/.test(code) && code !== "XXX") setCurrency(code);
  }, []);

  const load = useCallback(async () => {
    const seq = ++latest.current;
    setLoading(true);
    setLoadError(null);
    try {
      const hid = (await api.listHouseholds())[0]?.id;
      if (seq !== latest.current) return;
      if (!hid) throw new Error("No household");
      setHouseholdId(hid);
      const [nw, sum, flow, spend, inc] = await Promise.all([
        api.getNetWorth(hid, currency),
        api.getPeriodSummary(hid, days, currency),
        api.getCashFlow(hid, days, currency),
        api.getSpendingByCategory(hid, days, currency),
        api.getIncomeByCategory(hid, days, currency),
      ]);
      if (seq !== latest.current) return;
      if (sum.currency !== currency || nw.currency !== currency) throw new Error("Wrong currency");
      setNetWorth(nw);
      setSummary(sum);
      setCashFlow(flow);
      setSpending(spend);
      setIncome(inc);
    } catch (err) {
      if (seq !== latest.current) return;
      if (isUnauthorized(err)) router.replace("/login");
      else setLoadError(userFacingError(err, "Could not load insights in this currency."));
    } finally {
      if (seq === latest.current) {
        setLoading(false);
      }
    }
  }, [days, currency, router]);

  useEffect(() => {
    void load();
    return () => { latest.current++; };
  }, [load]);


  return (
    <AppShell householdId={householdId} onRefresh={load}>
      <div className="page-header">
        <div>
          <h1>Insights</h1>
          <p>Cash flow includes transfers and excludes brokerage activity. Each currency is shown separately.</p>
        </div>
        <div className="page-actions">
        <select aria-label="Report currency" value={currency} onChange={e => {setLoading(true); setCurrency(e.target.value);}}>
          {Array.from(new Set(["CAD", "USD", currency, ...(netWorth?.accounts ?? []).map(a => a.currency)]))
            .filter(c => c && c !== "XXX").map(c => <option key={c}>{c}</option>)}
        </select>
        <Segmented<`${RangeDays}`>
          aria-label="Period"
          layoutId="insights-period-pill"
          value={`${days}`}
          onChange={(v) => { if (Number(v) !== days) { setLoading(true); setDays(Number(v) as RangeDays); } }}
          options={RANGES.map((d) => ({
            value: `${d}` as `${RangeDays}`,
            label: d === 365 ? "1y" : `${d}d`,
          }))}
        />
        </div>
      </div>

      {loadError ? <p role="alert" className="error">{loadError} <button className="btn btn-ghost" onClick={load}>Try again</button></p> : loading ? (
          <InsightsSkeleton />
        ) : (
          <FadeIn key={days}>
            <div className="insight-summary">
              <div className="insight-stat">
                <div className="label">Income</div>
                <div className="amount positive">
                  {summary ? formatMoney(summary.income_total, summary.currency) : "—"}
                </div>
              </div>
              <div className="insight-stat">
                <div className="label">Spending</div>
                <div className="amount">
                  {summary ? formatMoney(summary.spending_total, summary.currency) : "—"}
                </div>
              </div>
              <div className="insight-stat">
                <div className="label">Net</div>
                <div className="amount">
                  {summary ? formatMoney(summary.net, summary.currency) : "—"}
                </div>
              </div>
              <div className="insight-stat">
                <div className="label">Net worth</div>
                <div className="amount">
                  {netWorth ? formatMoney(netWorth.total, netWorth.currency) : "—"}
                </div>
              </div>
            </div>

            <details className="figures">
              <summary>View chart data in {currency}</summary>
              <table>
                <caption>Daily cash flow over {days} days</caption>
                <thead><tr><th>Date</th><th>Income</th><th>Spending</th></tr></thead>
                <tbody>{cashFlow.map(row => <tr key={row.date}><th scope="row">{row.date}</th><td>{formatMoney(row.income, currency)}</td><td>{formatMoney(row.spending, currency)}</td></tr>)}</tbody>
              </table>
              {[spending, income].map((items, i) => <table key={i}>
                <caption>{i ? "Income" : "Spending"} by category</caption>
                <tbody>{items.map((row, j) => <tr key={j}><th scope="row">{row.name}</th><td>{formatMoney(row.amount,currency)}</td></tr>)}</tbody>
              </table>)}
            </details>
            <div className="insight-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setPieOpen(true)}
              >
                Category breakdown
              </button>
            </div>

            <div className="tile chart-tile">
              <div className="flow-heading">
                <h2>Cash flow</h2>
                <Segmented<"timeline" | "sankey">
                  aria-label="Cash flow view"
                  layoutId="cash-flow-view"
                  options={[{value:"timeline", label:"Timeline"}, {value:"sankey", label:"Sankey"}]}
                  value={view}
                  onChange={setView}
                />
              </div>
              {view === "sankey" && householdId ? (
                <CashFlowSankey key={householdId + days + currency} householdId={householdId} days={days} currency={currency} />
              ) : <>
                <p className="muted" style={{ marginTop: 6 }}>
                  Income vs spending over the last {days} days.
                </p>
                <CashFlowChart data={cashFlow} />
              </>}
            </div>

            <div className="insight-split">
              <div className="tile chart-tile">
                <h2>Spending by category</h2>
                <p className="muted" style={{ marginTop: 6 }}>
                  Where money went this period.
                </p>
                <CategoryBars
                  data={spending}
                  color={colors.spending}
                  emptyLabel="No categorized spending yet — link a bank or wait for sync."
                />
              </div>
              <div className="tile chart-tile">
                <h2>Income by category</h2>
                <p className="muted" style={{ marginTop: 6 }}>
                  Paycheques, transfers, and other inflows.
                </p>
                <CategoryBars
                  data={income}
                  color={colors.income}
                  emptyLabel="No categorized income yet."
                />
              </div>
            </div>
          </FadeIn>
      )}

      <CategoryPieModal
        open={pieOpen}
        onClose={() => setPieOpen(false)}
        data={spending}
        days={days}
        currency={summary?.currency ?? "CAD"}
        loading={loading}
        error={loadError}
      />
    </AppShell>
  );
}
