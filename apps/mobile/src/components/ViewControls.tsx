import { useRef, useState } from "react";
import { Keyboard, Pressable, StyleSheet, Text, View } from "react-native";
import { aiProviderName, normalizePrompt, viewSourceText, type ViewSpec } from "@woney/api-client";
import { api } from "../api";
import { useSuggestionMode } from "../screens/AccountScreen";
import { useAction } from "../screens/data";
import { colors } from "../theme";
import { Action, Field, Icon, Link, Notice, ui } from "./Ledger";

export function Segments<T extends string>({ values, value, onChange, labels, disabled }: {
  values: readonly T[]; value: T; onChange: (value: T) => void; labels?: Partial<Record<T, string>>; disabled?: boolean;
}) {
  return (
    <View style={styles.segment}>
      {values.map((id) => {
        const active = id === value;
        return (
          <Pressable key={id} onPress={() => onChange(id)} disabled={disabled} accessibilityRole="button"
            accessibilityState={{ selected: active, disabled }} style={({ pressed }) =>
              [ui.touch, styles.option, active && { backgroundColor: colors.card }, (pressed || disabled) && { opacity: 0.65 }]}>
            <Text style={[ui.caption, active && { fontWeight: "600", color: colors.text }]}>
              {labels?.[id] ?? id.charAt(0).toUpperCase() + id.slice(1)}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

type Scope = "analysis" | "activity" | "accounts" | "holdings" | "goals" | "budget" | "connections" | "history";
const examples: Record<Scope, string> = {
  analysis: "Compare Uber Eats vs other restaurants as a bar chart",
  activity: "Show Amazon purchases over $50",
  accounts: "Show savings accounts",
  holdings: "Show my largest holdings in a bar chart",
  goals: "Show active goals",
  budget: "Show categories over budget",
  connections: "Show sample accounts",
  history: "Show chats about groceries",
};

export function ViewControls({ scope, value, reset, onChange, labels = [], currencies, disabled, localOnly = false }: {
  scope: Scope; value: ViewSpec; reset: ViewSpec; onChange: (next: ViewSpec) => void;
  labels?: string[]; currencies?: string[]; disabled?: boolean; localOnly?: boolean;
}) {
  const [panel, setPanel] = useState<"prompt" | "filters" | null>(null);
  const [draft, setDraft] = useState(value);
  const [prompt, setPrompt] = useState("");
  const action = useAction();
  const mode = useSuggestionMode();
  const suggest = !!mode && !mode.generated_chat && !localOnly && scope !== "history" && scope !== "connections";
  const latest = useRef(value);
  latest.current = value;
  const feedback = viewSourceText(value);
  const locked = disabled || action.busy;
  const report = scope === "analysis" || scope === "activity";
  const positions = scope === "accounts" || scope === "holdings";
  const statuses = scope === "goals" ? ["", "active", "high", "behind", "paused", "completed"]
    : scope === "budget" ? ["", "over"] : [];
  function edit(patch: Partial<ViewSpec>) {
    setDraft({ ...draft, ...patch });
    action.setError("");
  }
  function toggle(next: typeof panel) {
    Keyboard.dismiss();
    setDraft(value);
    action.setError("");
    setPanel(next === panel ? null : next);
  }
  function apply(next: ViewSpec) {
    if (!report) {
      const charts = positions ? ["list", "bar"] : statuses.length ? ["list", "bar", "pie"] : [];
      if (charts.length && next.chart !== value.chart && !charts.includes(next.chart)) {
        action.setError("That chart is available in Insights. Choose a view supported here.");
        return;
      }
      next = normalizePrompt(next, { ...value, query: next.query, exclude: next.exclude,
        currency: currencies ? next.currency : value.currency,
        chart: charts.includes(next.chart) ? next.chart : value.chart,
        status: statuses.includes(next.status) ? next.status : value.status,
        sort: positions && next.sort !== "oldest" ? next.sort : value.sort }, false);
    }
    if (report && ((next.from && !validDate(next.from)) || (next.to && !validDate(next.to)) ||
        (next.from && next.to && next.from > next.to))) {
      action.setError("Use valid dates in YYYY-MM-DD order, with the earlier date first.");
      return;
    }
    if (report && ([next.min, next.max].some((n) => n && !/^\d{1,12}(\.\d{1,2})?$/.test(n)) ||
      (next.max && Number(next.min) > Number(next.max)))) {
      action.setError("Check the amount range. Use positive numbers with up to two decimals.");
      return;
    }
    if (currencies && !currencies.includes(next.currency)) {
      action.setError("Choose an available currency from Filters.");
      return;
    }
    if (JSON.stringify(value) === JSON.stringify(next) && panel === "prompt") {
      action.setError("Try naming a category, a filter or a chart, or use Filters.");
      return;
    }
    onChange(next);
    setPrompt("");
    toggle(null);
  }
  function interpret() {
    if (!prompt.trim() || locked) return;
    void action.run("prompt", async () => {
      const next = await api.promptView(prompt.trim(), value, labels, suggest);
      if (latest.current !== value) {
        action.setError("Filters changed. Apply again to use the new selection.");
        return;
      }
      apply(next);
    },
      (e) => e instanceof Error && e.message.includes("dates only")
        ? "Bank records only have dates. Try a date range or weekends."
        : "That view couldn’t be applied. Use Filters to adjust it manually.");
  }
  const active = JSON.stringify(value) !== JSON.stringify(reset);
  const summary = [value.compare ? `${value.query} vs ${value.compare}` : value.query, value.exclude && `Except ${value.exclude}`,
    statuses.includes(value.status) && value.status, scope === "activity" && value.from,
    scope === "activity" && value.to && `to ${value.to}`,
    report && value.min && `Min ${value.min}`, report && value.max && `Max ${value.max}`,
    report && value.day !== "all" && value.day, report && value.direction !== "all" && value.direction,
    (report || positions) && value.sort !== "newest" && value.sort,
    currencies && value.currency && scope !== "analysis" && value.currency].filter(Boolean).join("  ·  ");

  return (
    <View style={{ gap: 6 }}>
      <View style={[ui.row, { columnGap: 17 }]}>
        {(["prompt", "filters"] as const).map((id) => (
          <Pressable key={id} accessibilityRole="button" accessibilityState={{ expanded: panel === id, disabled: locked }}
            style={[ui.row, ui.touch, { columnGap: 6 }]} onPress={() => toggle(id)} disabled={locked}>
            <Icon name={id === "prompt" ? "prompt" : "filter"} active={panel === id} />
            <Text style={ui.link}>{id === "prompt" ? "Ask to change" : "Filters"}</Text>
          </Pressable>
        ))}
        {(active || panel) && <Link label="Reset" disabled={locked} onPress={() => {
          onChange(reset); setPrompt(""); toggle(null);
        }} />}
      </View>
      {!panel && feedback && <Text style={ui.caption} accessibilityLiveRegion="polite">{feedback}</Text>}
      {!panel && !!summary && <Text style={ui.caption} accessibilityLiveRegion="polite">{summary}</Text>}
      {panel === "prompt" && <View style={ui.form}>
        <Field label="How should this view change?" value={prompt} placeholder={examples[scope]}
          placeholderTextColor={colors.muted} onChangeText={(text) => { setPrompt(text); action.setError(""); }}
          maxLength={350} multiline editable={!locked} />
        <Text style={ui.caption}>{examples[scope]}</Text>
        <Text style={ui.caption}>{!suggest ? "Interpreted on this device." :
          mode.provider === "presets" ? "Woney can use saved GPT suggestions." :
          "Only preset labels can go to " + aiProviderName(mode) + "."} View changes never edit records.</Text>
        <Notice message={action.error} />
        <Action label="Apply view" disabled={!prompt.trim() || locked} busy={action.busy} onPress={interpret} />
      </View>}
      {panel === "filters" && <View style={ui.form}>
        <Field label={report ? "Merchant, category or description" : "Name contains"} value={draft.query}
          onChangeText={(query) => edit({ query })} />
        {report && <Field label="Compare with" placeholder="Another merchant or category" value={draft.compare}
          onChangeText={(compare) => edit({ compare })} />}
        <Field label="Exclude" value={draft.exclude} onChangeText={(exclude) => edit({ exclude })} />
        {currencies && <><Text style={ui.title}>Currency</Text><Segments values={currencies} value={draft.currency}
          labels={{ "": "All" }} onChange={(currency) => edit({ currency })} /></>}
        {!!statuses.length && <Segments values={statuses} value={draft.status} labels={{ "": "All" }}
          onChange={(status) => edit({ status })} />}
        {positions && <>
          <Segments values={["list", "bar"] as const} value={draft.chart} onChange={(chart) => edit({ chart })} />
          <Segments values={["newest", "largest"] as const} value={draft.sort}
            labels={{ newest: "Name A–Z", largest: "Largest first" }} onChange={(sort) => edit({ sort })} />
        </>}
        {report && <>
          <View style={ui.row}>
            <View style={ui.grow}><Field label="From" placeholder="YYYY-MM-DD" value={draft.from} maxLength={10}
              onChangeText={(from) => edit({ from })} /></View>
            <View style={ui.grow}><Field label="To" placeholder="YYYY-MM-DD" value={draft.to} maxLength={10}
              onChangeText={(to) => edit({ to })} /></View>
          </View>
          <Segments values={["all", "weekday", "weekend"] as const} value={draft.day} labels={{ all: "All days" }}
            onChange={(day) => edit({ day })} />
          <Segments values={["all", "income", "spending"] as const} value={draft.direction}
            labels={{ all: "Both" }} onChange={(direction) => edit({ direction })} />
          <View style={ui.row}>
            <View style={ui.grow}><Field label="Minimum" keyboardType="decimal-pad" value={draft.min} onChangeText={(min) => edit({ min })} /></View>
            <View style={ui.grow}><Field label="Maximum" keyboardType="decimal-pad" value={draft.max} onChangeText={(max) => edit({ max })} /></View>
          </View>
          <Text style={ui.title}>Order transactions</Text>
          <Segments values={["newest", "largest", "oldest"] as const} value={draft.sort}
            onChange={(sort) => edit({ sort })} />
        </>}
        <Notice message={action.error} />
        <Action label="Apply filters" disabled={locked} onPress={() => apply(draft)} />
      </View>}
    </View>
  );
}

function validDate(date: string) {
  return /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date;
}

const styles = StyleSheet.create({
  segment: { flexDirection: "row", flexWrap: "wrap", borderRadius: 20, padding: 3, backgroundColor: colors.border },
  option: { borderRadius: 18, flexGrow: 1, paddingHorizontal: 8, paddingVertical: 5 },
});
