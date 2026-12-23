import { useCallback, useMemo, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import Svg, { Circle, Line, Path } from "react-native-svg";
import {
  analyzeView, defaultView, merchantLabel, normalizePrompt, type NamedAmount, type TransactionResponse, type ViewSpec,
} from "@woney/api-client";
import { api } from "../api";
import { Action, Link, Page, TransactionLine, ui } from "../components/Ledger";
import { Segments, ViewControls } from "../components/ViewControls";
import { cashReportRows, dayLabel } from "../mobile";
import { colors, money } from "../theme";
import { CashFlowReport } from "./CashFlowReport";
import { useData } from "./data";

export function InsightsScreen({ householdId, seed, serial }: { householdId: string; seed?: ViewSpec; serial: number }) {
  const resource = useData(useCallback(() => cashReportRows(api, householdId), [householdId]));
  return (
    <Page title="Insights" resource={resource}>
      {resource.data && <Analysis key={serial} rows={resource.data} seed={seed} />}
      <Text style={ui.caption}>Cash flow includes transfers and excludes investments. Each currency is shown separately.</Text>
      <Link label="Refresh insights" disabled={resource.busy} onPress={resource.refresh} />
    </Page>
  );
}

export function labelsFor(rows: TransactionResponse[]) {
  return [...new Set(rows.flatMap((row) => [merchantLabel(row), row.category_name ?? ""]).filter(Boolean))];
}

export function currenciesFor(rows: TransactionResponse[]) {
  return [...new Set(["CAD", "USD", ...rows.map((t) => t.currency).filter((c) => /^[A-Z]{3}$/.test(c) && c !== "XXX")])];
}

export function Analysis({ rows, document = false, seed }: { rows: TransactionResponse[]; document?: boolean; seed?: ViewSpec }) {
  const initial = { ...defaultView(document ? rows[0]?.currency : "CAD", document ? 0 : 30), chart: "sankey" as const };
  const [view, setView] = useState<ViewSpec>(() =>
    seed ? normalizePrompt(seed, { ...seed, currency: seed.currency || "CAD" }) : initial);
  const [count, setCount] = useState(20);
  const labels = useMemo(() => labelsFor(rows), [rows]);
  const currencies = useMemo(() => currenciesFor(rows), [rows]);
  const result = useMemo(() => analyzeView(rows, view), [rows, view]);
  const period = view.from && view.to ? `${dayLabel(view.from)} to ${dayLabel(view.to)}`
    : view.from ? `From ${dayLabel(view.from)}` : view.to ? `To ${dayLabel(view.to)}` : "All dates";
  function change(next: ViewSpec) { setCount(20); setView(next); }
  const range = ["7", "30", "90", "0"].find((n) => {
    const { from, to } = defaultView(view.currency, Number(n));
    return from === view.from && to === view.to;
  }) ?? "custom";
  const line = view.chart === "line";
  return (
    <>
      <Segments values={["sankey", "pie", "bar", "line", "list"] as const}
        value={view.chart} onChange={(chart) => change({ ...view, chart })} />
      <View style={ui.between}>
        <Segments values={["7", "30", "90", "0"]} value={range}
          labels={{ "7": "7d", "30": "30d", "90": "90d", "0": "All" }} onChange={(value) => {
            const { from, to } = defaultView(view.currency, Number(value));
            change({ ...view, from, to });
          }} />
        <Segments values={currencies} value={view.currency} onChange={(currency) => change({ ...view, currency })} />
      </View>
      {!line && view.chart !== "list" && !view.compare && (
        <Segments values={["category", "merchant", "month", "weekday"] as const} value={view.group}
          onChange={(group) => change({ ...view, group })} />
      )}
      <ViewControls scope="analysis" localOnly={document} value={view} onChange={change} reset={initial}
        labels={labels} currencies={currencies} />
      {!result.items.length ? (
        <View style={ui.form}>
          <Text style={ui.heading}>No matching activity</Text>
          <Text style={ui.detail}>Check the currency, filters or date range.</Text>
          <Action label="Clear filters and show all dates" secondary
            onPress={() => change({ ...initial, ...defaultView(view.currency, 0), chart: view.chart })} />
        </View>
      ) : !result.flow.length && view.chart !== "list" ? (
        <Text style={ui.detail}>No money moved for these filters. Switch to List to inspect the entries.</Text>
      ) : view.chart === "sankey" ? (
        <CashFlowReport data={result.sankey} period={period} />
      ) : (
        <>
          <Text style={ui.detail}>{period} · {view.currency}</Text>
          {line ? <Trend result={result} currency={view.currency} /> :
            view.chart === "list" ? <>
              <Text style={ui.heading}>{result.items.length} transactions</Text>
              <View style={ui.paper}>
                {result.items.slice(0, count).map((item) => <TransactionLine key={item.id} item={item} />)}
              </View>
              {count < result.items.length && <Link label="Show more" onPress={() => setCount(count + 20)} />}
            </> : <>
              <Amounts title="Spending" values={result.spending} currency={view.currency} pie={view.chart === "pie"} />
              <Amounts title="Income" values={result.income} currency={view.currency} pie={view.chart === "pie"} />
            </>}
        </>
      )}
      {result.items.some((row) => !row.category_name) && <Text style={ui.caption}>
        Uncategorized entries use suggested categories for this view only.
      </Text>}
    </>
  );
}

const palette = ["#11624D", "#AD7430", "#677EA0", "#BB6152", "#856C9B", "#627E79", "#655849"];
export function Amounts({ title, values, currency, pie }: {
  title: string; values: NamedAmount[]; currency: string; pie: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const cents = values.map((row) => Math.round(Number(row.amount) * 100));
  const total = cents.reduce((a, b) => a + b, 0);
  const max = Math.max(1, ...cents);
  if (!total) return null;
  let offset = 0;
  const wedges = cents.slice(0, 6);
  if (cents.length > 6) wedges.push(cents.slice(6).reduce((a, b) => a + b, 0));
  return (
    <View style={ui.form}>
      <View style={ui.between}>
        <Text accessibilityRole="header" style={ui.heading}>{title}</Text>
        <Text style={ui.amount}>{money(total / 100, currency)}</Text>
      </View>
      {pie && <View style={{ alignItems: "center" }}>
        <Svg width={173} height={173} viewBox="0 0 100 100" accessible={false}>
          {wedges.map((n, index) => {
            const length = n / total * 50 * Math.PI;
            const start = offset;
            offset += length;
            return <Circle key={index} cx={50} cy={50} r={25} strokeWidth={50} stroke={palette[index]} fill="none"
              transform="rotate(-90 50 50)" strokeDasharray={[length, 50 * Math.PI]} strokeDashoffset={-start} />;
          })}
        </Svg>
      </View>}
      {pie && cents.length > 7 && <Text style={ui.caption}>The last slice combines all entries after the first six.</Text>}
      {values.slice(0, expanded ? values.length : 7).map((value, i) => (
        <View key={i} accessible style={{ gap: 6 }}>
          <View style={ui.between}>
            <View style={[ui.row, { flexBasis: 107, flexGrow: 1, columnGap: 7 }]}>
              <View style={[styles.dot, { backgroundColor: palette[Math.min(i, 6)] }]} />
              <Text style={[ui.title, ui.grow]}>{value.name}</Text>
            </View>
            <Text style={ui.detail}>{money(value.amount, currency)} · {Math.round(cents[i] / total * 100)}%</Text>
          </View>
          {!pie && <View style={ui.track}><View style={{ width: `${cents[i] / max * 100}%`, height: 6,
            backgroundColor: palette[Math.min(i, 6)] }} /></View>}
        </View>
      ))}
      {values.length > 7 && <Link label={expanded ? "Show fewer" : `Show all ${values.length}`}
        onPress={() => setExpanded(!expanded)} />}
    </View>
  );
}

function Trend({ result, currency }: { result: ReturnType<typeof analyzeView>; currency: string }) {
  const [show, setShow] = useState(false);
  const points = result.flow;
  if (!points.length) return <Text style={ui.body}>No dated transactions for this chart.</Text>;
  const days = points.map((point) => Date.parse(point.date));
  const amounts = points.map((point) => Number(point.net));
  const low = Math.min(0, ...amounts);
  const high = Math.max(0, ...amounts);
  const height = high - low || 1;
  const x = (i: number) => days.length === 1 ? 150 : 7 + 286 * (days[i] - days[0]) / (days[days.length - 1] - days[0] || 1);
  const y = (n: number) => 8 + 123 * (high - n) / height;
  const path = amounts.map((amount, i) => `${i ? "L" : "M"} ${x(i)} ${y(amount)}`).join(" ");
  return (
    <View style={ui.form}>
      <Text style={ui.heading}>Net cash flow by day</Text>
      <Text style={ui.amount}>{money(result.sankey.net, currency)} total</Text>
      <Svg width="100%" height={140} viewBox="0 0 300 140" preserveAspectRatio="none" accessible={false}>
        <Line x1={0} x2={300} y1={y(0)} y2={y(0)} stroke={colors.borderStrong} strokeDasharray="4 4" />
        <Path d={path} fill="none" stroke={colors.positive} strokeWidth={2.5} />
        {amounts.map((n, i) => <Circle key={i} cx={x(i)} cy={y(n)} r={3} fill={n < 0 ? colors.danger : colors.positive} />)}
      </Svg>
      <View style={ui.between}><Text style={ui.caption}>{dayLabel(points[0].date)}</Text>
        {points.length > 1 && <Text style={ui.caption}>{dayLabel(points[points.length - 1].date)}</Text>}</View>
      <Text style={ui.caption}>Each point shows net activity for that day. The dashed line marks zero.</Text>
      <Link label={show ? "Hide daily values" : "Show daily values"} onPress={() => setShow(!show)} />
      {show && points.map((point) => (
        <View key={point.date} accessible style={ui.between}>
          <Text style={ui.detail}>{dayLabel(point.date)}</Text>
          <Text style={ui.amount}>{money(point.net, currency)}</Text>
        </View>
      ))}
    </View>
  );
}

const styles = StyleSheet.create({ dot: { width: 10, height: 10, borderRadius: 5 } });
