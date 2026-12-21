"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  analyzeView,
  defaultView,
  type AccountResponse,
  type TransactionResponse,
  type ViewSpec,
} from "@woney/api-client";
import { CashFlowSankey } from "@/components/charts/CashFlowSankey";
import { ReportBody, ViewControls } from "@/components/Explore";
import { InsightsSkeleton } from "@/components/Skeleton";
import { AppShell } from "@/components/ui";
import { api } from "@/lib/api";
import { isUnauthorized, userFacingError } from "@/lib/errors";
import { isInvestment, formatMoney } from "@/lib/ui";

export default function InsightsPage() {
  const router = useRouter();
  const [household, setHousehold] = useState("");
  const [rows, setRows] = useState<TransactionResponse[]>([]);
  const [accounts, setAccounts] = useState<AccountResponse[]>([]);
  const [account, pick] = useState("");
  const [worth, setWorth] = useState<Record<string, string | null>>({});
  const [view, change] = useState<ViewSpec>(() => defaultView());
  const [error, fail] = useState("");
  const [loading, wait] = useState(true);
  const latest = useRef(0);
  const load = useCallback(async () => {
    const seq = ++latest.current;
    wait(true);
    fail("");
    try {
      const hid = (await api.listHouseholds())[0]?.id;
      if (!hid) throw new Error();
      const [activity, list, nw] = await Promise.all([
        api.listAllTransactions(hid),
        api.listAccounts(hid, true),
        api.getNetWorth(hid),
      ]);
      if (seq !== latest.current) return;
      const cash = list.filter((a) => !isInvestment(a));
      const ids = new Set(cash.map((a) => a.id));
      setHousehold(hid);
      setAccounts(cash);
      setRows(activity.filter((t) => ids.has(t.account_id)));
      setWorth(nw.totals);
    } catch (err) {
      if (seq !== latest.current) return;
      if (isUnauthorized(err)) router.replace("/login");
      else fail(userFacingError(err, "Couldn’t load complete activity."));
    } finally {
      if (seq === latest.current) wait(false);
    }
  }, [router]);
  useEffect(() => {
    const p = new URLSearchParams(window.location.search);
    const code = p.get("currency");
    change({
      ...defaultView(code && /^[A-Z]{3}$/.test(code) && code !== "XXX" ? code : "CAD"),
      chart: p.get("view") === "sankey" ? "sankey" : "line",
    });
    void load();
    return () => {
      latest.current++;
    };
  }, [load]);
  const data = useMemo(
    () => analyzeView(account ? rows.filter((t) => t.account_id === account) : rows, view),
    [account, rows, view],
  );
  const simpleDays = [7, 30, 90, 365].find((days) => {
    const v = defaultView(view.currency, days);
    return (
      !account &&
      !view.query &&
      !view.exclude &&
      !view.compare &&
      !view.min &&
      !view.max &&
      view.group === "category" &&
      view.direction === "all" &&
      view.day === "all" &&
      view.from === v.from &&
      view.to === v.to
    );
  });
  return (
    <AppShell householdId={household} onRefresh={load}>
      <div className="page-header">
        <div>
          <h1>Insights</h1>
          <p>Includes transfers and excludes investments. Each currency is shown separately.</p>
        </div>
        <div className="chart-picker" role="group" aria-label="Period">
          {[7, 30, 90, 365, 0].map((n) => {
            const period = defaultView(view.currency, n);
            return (
              <button
                type="button"
                key={n}
                aria-pressed={view.from === period.from && view.to === period.to}
                onClick={() => change({ ...view, from: period.from, to: period.to })}
              >
                {n === 365 ? "1y" : n ? n + "d" : "All"}
              </button>
            );
          })}
        </div>
      </div>
      {error ? (
        <p role="alert" className="error">
          {error}{" "}
          <button className="btn btn-ghost" onClick={load}>
            Try again
          </button>
        </p>
      ) : loading ? (
        <InsightsSkeleton />
      ) : (
        <>
          <ViewControls
            rows={rows}
            view={view}
            change={change}
            extra={!!account}
            reset={() => {
              change(defaultView(view.currency));
              pick("");
            }}
          >
            <label>
              Account
              <select value={account} onChange={(e) => pick(e.target.value)}>
                <option value="">All accounts</option>
                {accounts.map((a) => (
                  <option value={a.id} key={a.id}>
                    {a.display_name || a.name}
                  </option>
                ))}
              </select>
            </label>
          </ViewControls>
          {account && (
            <p>
              {accounts.find((a) => a.id === account)?.display_name ||
                accounts.find((a) => a.id === account)?.name}
            </p>
          )}
          <div className="tile report-paper">
            <ReportBody
              view={view}
              data={data}
              graph={
                view.chart === "sankey" && simpleDays ? (
                  <CashFlowSankey
                    key={household + simpleDays + view.currency}
                    householdId={household}
                    days={simpleDays}
                    currency={view.currency}
                  />
                ) : null
              }
            />
          </div>
          <p className="scope-line">
            Current net worth across visible accounts ·{" "}
            {formatMoney(worth[view.currency] ?? null, view.currency)}
          </p>
        </>
      )}
    </AppShell>
  );
}
