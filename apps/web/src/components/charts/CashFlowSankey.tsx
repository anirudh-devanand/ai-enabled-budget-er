"use client";

import { sankeyLayout, type SankeyBand, type SankeyResponse } from "@woney/api-client";
import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api } from "@/lib/api";
import { isUnauthorized } from "@/lib/errors";
import { formatMoney } from "@/lib/ui";
import styles from "./CashFlowSankey.module.css";

const greens = ["#216954", "#519080", "#80ac91", "#4a827e", "#82b5ac", "#76988c"];
const golds = ["#b78636", "#ce7959", "#717e94", "#a191b5", "#848559", "#b5a599"];
function color(band: SankeyBand, i: number) {
  if (band.kind === "deficit") return "#c66256";
  if (band.kind === "surplus") return "#51b990";
  return (band.kind === "income" ? greens : golds)[i];
}

type Diagram = ReturnType<typeof sankeyLayout>;

export function CashFlowSankey({ householdId, days, currency }: {
  householdId: string; days: number; currency: string;
}) {
  const [result, setResult] = useState<{ data: SankeyResponse; graph: Diagram } | null>();
  const [attempt, setAttempt] = useState(0);
  const router = useRouter();

  useEffect(() => {
    let current = true;
    setResult(undefined);
    api.getSankey(householdId, days, currency).then(data => {
      if (current) setResult({ data, graph: sankeyLayout(data) });
    }).catch(error => {
      if (!current) return;
      if (isUnauthorized(error)) router.replace("/login");
      else setResult(null);
    });
    return () => { current = false; };
  }, [attempt, householdId, days, currency, router]);

  if (result === undefined) return <p role="status">Loading cash flow…</p>;
  if (!result) return <p role="alert">The diagram couldn’t load.{" "}
    <button className="btn btn-ghost" onClick={() => setAttempt(a => a + 1)}>Retry diagram</button>
  </p>;
  if (!result.graph.left.length) {
    return <p className={styles.empty}>No cash flow in {currency} over the last {days} days. Try a longer period or another currency.</p>;
  }
  return <FlowDiagram {...result} />;
}

export function FlowDiagram({ data, graph = sankeyLayout(data), period }: { data: SankeyResponse; graph?: Diagram; period?:string }) {
  const [selected, select] = useState<string>();
  const [hovered, hover] = useState<string>();
  const { width, height, hub, barWidth, left, right } = graph;
  const active = [...left, ...right].find(b => b.id === (hovered ?? selected));
  const toggle = (band: SankeyBand) => select(id => id === band.id ? undefined : band.id);
  const money = (value: number) => formatMoney(value, data.currency);
  const total = Math.max(data.income_total, data.spending_total);
  const sides = [left, right];
  const balance = data.net === 0 ? "Income matched spending" :
    money(Math.abs(data.net)) + (data.net > 0 ? " left over" : " shortfall");
  const headers = [data.net < 0 ? "Income & deficit" : "Income", data.net > 0 ? "Spending & surplus" : "Spending"];
  return <figure className={styles.figure} aria-label="Cash flow diagram" onMouseLeave={() => hover(undefined)}>
    <figcaption aria-live="polite">
      <b>{active ? active.label + " · " + money(active.value) : balance}</b>
      <span>{active
        ? new Intl.NumberFormat("en-CA", {style:"percent", maximumFractionDigits:1}).format(active.value / total) + " of cash flow"
         : period ?? ("Last " + data.days + " days")}</span>
    </figcaption>
    <div className={styles.head} aria-hidden><span>{headers[0]}</span><span>{headers[1]}</span></div>
    <div className={styles.chart}>
      <svg aria-hidden viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none"
        onMouseLeave={() => hover(undefined)}>
        {sides.map((bands, side) => bands.map((b, i) =>
          <g key={b.id} fill={color(b, i)} opacity={active && active.id !== b.id ? .28 : 1}
            onClick={() => toggle(b)} onMouseEnter={() => hover(b.id)}>
            <title>{b.label + " · " + money(b.value)}</title>
            <path d={b.path} fillOpacity={active?.id === b.id ? .85 : .54} />
            <rect x={b.x} y={b.y} width={barWidth} height={b.height} />
            <line className={styles.guide} x1={side ? width : 0} y1={b.y + b.height / 2}
              x2={side ? width + 32 : -32} y2={height * (i + .5) / bands.length}
              stroke={color(b, i)} strokeOpacity=".7" vectorEffect="non-scaling-stroke" />
          </g>))}
        <rect {...hub} width={barWidth} fill="var(--ink)" />
      </svg>
      {sides.map((bands, side) => <div key={side} role="group" className={styles.key}
        aria-label={headers[side]} onMouseLeave={() => hover(undefined)}>
        {bands.map((b,i) => <button type="button" key={b.id} aria-pressed={selected === b.id}
          onClick={() => toggle(b)} onMouseEnter={() => hover(b.id)}
          onKeyDown={e => { if (e.key === "Escape") select(undefined); }}>
          <i aria-hidden style={{backgroundColor: color(b, i)}} />
          <span>{b.label}<b>{money(b.value)}</b></span>
        </button>)}
      </div>)}
    </div>
    {sides.some(rows => rows.some(b => b.grouped)) && <details className="figures">
      <summary>All cash flow categories</summary>
      {(["income","spending"] as const).map(kind => <table key={kind}>
        <caption>{kind === "income" ? "Income" : "Spending"}</caption>
        <tbody>{data.nodes.filter(n => n.kind === kind).map(n =>
          <tr key={n.id}><th scope="row">{n.label}</th><td>{money(n.value)}</td></tr>)}</tbody>
      </table>)}
    </details>}
  </figure>;
}
