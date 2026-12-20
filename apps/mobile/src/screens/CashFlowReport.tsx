import { useCallback, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from "react-native";
import Svg, { Path, Rect } from "react-native-svg";
import { sankeyLayout, type SankeyBand, type SankeyResponse } from "@woney/api-client";
import { api } from "../api";
import { Link, Notice, ui } from "../components/Ledger";
import { flowCurrencies } from "../mobile";
import { colors, money } from "../theme";
import { useData } from "./data";

const limit = 4;
const income = ["#307979", "#637DA2", "#9484AE", "#748587"];
const spending = ["#B37B31", "#B56353", "#7E6B98", "#937864"];

// Keep the full category names in the accessible breakdown below the graphic.
const shortLabels: Record<string, string> = {
  "Dining & Takeout": "Dining", Transportation: "Transport", "Housing & Rent": "Housing",
  "Utilities & Bills": "Utilities", Subscriptions: "Subs.", "Health & Fitness": "Health",
  Entertainment: "Leisure", "Fees & Charges": "Fees", Uncategorized: "No category",
};

function tint(band: SankeyBand, index: number) {
  if (band.kind === "surplus") return colors.positive;
  if (band.kind === "deficit") return colors.danger;
  return (band.kind === "income" ? income : spending)[index];
}

function layoutFor(data: SankeyResponse) {
  const left = data.nodes.filter((n) => n.kind === "income" || n.kind === "deficit").length;
  const right = data.nodes.filter((n) => n.kind === "spending" || n.kind === "surplus").length;
  const count = Math.min(limit, Math.max(2, left, right));
  // Reserve two text lines between adjacent endpoints, even for a one-cent band.
  return sankeyLayout(data, { width: 180, height: count * 56, limit, gap: 28, barWidth: 6 });
}

type Chart = ReturnType<typeof layoutFor>;

export function CashFlowReport({ householdId }: { householdId: string }) {
  const [currency, setCurrency] = useState("CAD");
  const [days, setDays] = useState(30);
  const accounts = useData(useCallback(() => api.listAccounts(householdId), [householdId]));
  const currencies = flowCurrencies(accounts.data ?? []);
  if (!currencies.includes(currency)) currencies.push(currency);
  const report = useData(useCallback(async () => {
    const data = await api.getSankey(householdId, days, currency);
    return { data, chart: layoutFor(data) };
  }, [householdId, days, currency]), `${householdId}/${days}/${currency}`);

  return (
    <>
      <View style={ui.between}>
        <View style={styles.options}>
          {[7, 30, 90].map((n) => (
            <Option key={n} label={`${n}d`} description={`Last ${n} days`}
              selected={days === n} onPress={() => setDays(n)} />
          ))}
        </View>
        <View style={styles.options}>
          {currencies.map((code) => (
            <Option key={code} label={code} selected={currency === code} onPress={() => setCurrency(code)} />
          ))}
        </View>
      </View>
      <Notice message={accounts.error && "Other account currencies couldn’t load."} retry={accounts.refresh} />
      <Notice message={report.error && (report.data ? `Earlier data shown. ${report.error}` : report.error)}
        retry={report.refresh} />
      {report.busy && (
        <View style={ui.row}>
          <ActivityIndicator color={colors.text} />
          <Text accessibilityLiveRegion="polite" style={ui.detail}>Loading cash flow…</Text>
        </View>
      )}
      {report.data && (report.data.chart.left.length ? (
        <Flow key={`${days}/${currency}`} {...report.data} />
      ) : (
        <View style={ui.form}>
          <Text style={ui.title}>No {currency} cash flow in the last {days} days</Text>
          <Text style={ui.detail}>Try a longer period or a different currency.</Text>
        </View>
      ))}
      <View>
        <Text style={ui.caption}>Cash flow includes transfers and excludes SnapTrade activity. Each currency is shown separately.</Text>
        {report.data && !report.error &&
          <Link label="Refresh cash flow" disabled={report.busy} onPress={report.refresh} />}
      </View>
    </>
  );
}

function Option({ label, description, selected, onPress }: {
  label: string; description?: string; selected: boolean; onPress: () => void;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} accessibilityLabel={description ?? label}
      onPress={onPress} style={({ pressed }) => [ui.touch, styles.option, (selected || pressed) && { backgroundColor: colors.card }]}>
      <Text style={[ui.detail, selected && { color: colors.text, fontWeight: "600" }]}>{label}</Text>
    </Pressable>
  );
}

function Flow({ data, chart }: { data: SankeyResponse; chart: Chart }) {
  const { currency, days, net } = data;
  const tone = net < 0 ? colors.danger : net > 0 ? colors.positive : colors.text;
  return (
    <>
      <View style={ui.form}>
        <View accessible accessibilityLiveRegion="polite" style={{ gap: 4 }}>
          <Text style={ui.detail}>Net cash flow · Last {days} days</Text>
          <Text style={[ui.mast, styles.net, { color: tone }]}>{net > 0 ? "+" : ""}{money(net, currency)}</Text>
        </View>
        <View style={ui.between}>
          <View accessible>
            <Text style={ui.caption}>Income</Text>
            <Text style={ui.amount}>{money(data.income_total, currency)}</Text>
          </View>
          <View accessible style={{ alignItems: "flex-end", marginLeft: "auto" }}>
            <Text style={ui.caption}>Spending</Text>
            <Text style={ui.amount}>{money(data.spending_total, currency)}</Text>
          </View>
        </View>
        <Diagram chart={chart} />
        <Text style={ui.caption}>Wider bands represent larger amounts. {net < 0
          ? "The deficit is how much you spent above your income."
          : net > 0 ? "The surplus is what was left after spending." : "Income matched spending."}</Text>
      </View>
      <Breakdown title="Income" data={data} bands={chart.left} />
      <Breakdown title="Spending" data={data} bands={chart.right} />
    </>
  );
}

function Diagram({ chart }: { chart: Chart }) {
  const { width, height, barWidth, left, right, hub } = chart;
  return (
    <View accessible accessibilityRole="image" style={styles.diagram}
      accessibilityLabel="Cash flow Sankey diagram. Exact amounts by category follow.">
      <Labels bands={left} height={height} left />
      <View style={ui.grow}>
        <Svg accessible={false} width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
          {[left, right].flatMap((side) => side.map((band, i) => (
            <Path key={band.id} d={band.path} fill={tint(band, i)} fillOpacity={0.47} />
          )))}
          {[left, right].flatMap((side) => side.map((band, i) => (
            <Rect key={`bar/${band.id}`} x={band.x} y={band.y} width={barWidth} height={band.height}
              fill={tint(band, i)} />
          )))}
          <Rect x={hub.x} y={hub.y} width={barWidth} height={hub.height} fill={colors.text} />
        </Svg>
      </View>
      <Labels bands={right} height={height} />
    </View>
  );
}

function Labels({ bands, height, left }: { bands: SankeyBand[]; height: number; left?: boolean }) {
  return (
    <View style={{ width: "25%", height }}>
      {bands.map((band) => (
        <View key={band.id} style={[styles.label, { top: band.y + band.height / 2 - 14 }]}>
          <Text numberOfLines={2} allowFontScaling={false}
            style={[styles.labelText, { textAlign: left ? "right" : "left" }]}>
            {shortLabels[band.label] ?? band.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

function Breakdown({ title, data, bands }: { title: string; data: SankeyResponse; bands: SankeyBand[] }) {
  const [expanded, setExpanded] = useState(false);
  const rows = bands.filter((b) => b.kind === "income" || b.kind === "spending");
  if (!rows.length) return null;
  return (
    <View style={{ gap: 10 }}>
      <Text accessibilityRole="header" style={ui.heading}>{title}</Text>
      <View style={ui.paper}>
        {rows.map((band, i) => {
          const details = band.grouped ? data.nodes.filter((node) =>
            node.kind === band.kind && !rows.some((row) => row.id === node.id)) : [];
          return (
            <View key={band.id} style={ui.entry}>
              <View accessible style={ui.between}>
                <View style={[ui.row, styles.legend]}>
                  <View style={[styles.dot, { backgroundColor: tint(band, i) }]} />
                  <Text style={[ui.title, ui.grow]}>{band.label}</Text>
                </View>
                <Text style={[ui.amount, { marginLeft: "auto" }]}>{money(band.value, data.currency)}</Text>
              </View>
              {band.grouped && (
                <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
                  style={ui.touch} onPress={() => setExpanded(!expanded)}>
                  <Text style={ui.link}>{expanded ? "Hide" : "Show"} {details.length} {band.kind} categories</Text>
                </Pressable>
              )}
              {expanded && details.map((node) => (
                <View key={node.id} accessible style={[ui.between, { paddingLeft: 16 }]}>
                  <Text style={ui.detail}>{node.label}</Text>
                  <Text style={ui.detail}>{money(node.value, data.currency)}</Text>
                </View>
              ))}
            </View>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  options: { flexDirection: "row", flexWrap: "wrap", borderRadius: 24, padding: 2, backgroundColor: colors.border, maxWidth: "100%" },
  option: { borderRadius: 22, paddingHorizontal: 8 },
  net: { fontVariant: ["tabular-nums"], fontSize: 29 },
  diagram: { flexDirection: "row", gap: 6, alignItems: "center", paddingVertical: 14 },
  label: { position: "absolute", left: 0, right: 0, height: 28, justifyContent: "center" },
  labelText: { color: colors.text, fontSize: 12, lineHeight: 14, fontWeight: "500" },
  legend: { flexBasis: 104, flexGrow: 1, columnGap: 8 },
  dot: { width: 9, height: 9, borderRadius: 5 },
});
