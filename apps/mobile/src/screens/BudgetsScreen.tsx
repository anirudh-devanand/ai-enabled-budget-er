import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { ApiError, defaultView, matchesLabel, type BudgetDetailResponse, type BudgetResponse } from "@woney/api-client";
import { api } from "../api";
import { Action, Choice, Field, Link, Notice, Progress, ui } from "../components/Ledger";
import { Segments, ViewControls } from "../components/ViewControls";
import { dayLabel, monthlyTargets, validGoalAmount } from "../mobile";
import { colors, money } from "../theme";
import { failure, outcomeUnknown, useAction, useData } from "./data";
import { Amounts } from "./InsightsScreen";
import { BudgetBuilder } from "./BudgetBuilder";

export function BudgetsScreen({ householdId, currency, budgets, budget, onSelect, onChanged, disabled }: {
  householdId: string; currency: string; budgets: BudgetResponse[]; budget?: BudgetDetailResponse | null;
  onSelect: (id: string) => void; onChanged: () => void; disabled: boolean;
}) {
  const categories = useData(useCallback(() => api.listCategories(householdId), [householdId]));
  const [notice, setNotice] = useState("");
  const [uncertain, setUncertain] = useState(false);
  const [category, setCategory] = useState("");
  const [target, setTarget] = useState("");
  const [editing, setEditing] = useState(false);
  const [building, setBuilding] = useState(false);
  const initial = { ...defaultView(currency, 0), chart: "list" as const };
  const [view, setView] = useState<ReturnType<typeof defaultView>>(initial);
  const action = useAction();
  const locked = disabled || action.busy || uncertain;
  const names = Object.fromEntries((categories.data ?? []).map((c) => [c.id, c.name]));
  const targets = monthlyTargets(budget, names);
  const splitTarget = targets.some((row) => row.category_id === category && row.breakdown.length > 1);
  const revisedTotal = targets.reduce(
    (sum, row) => row.category_id === category ? sum : sum + Math.round(Number(row.target) * 100),
    Math.round(Number(validGoalAmount(target)) * 100),
  );
  const builderLocked = locked || categories.busy || !categories.data?.length || !!categories.error;
  const rows = targets
    .filter((row) => matchesLabel(row.search, view.query) && (!view.exclude || !matchesLabel(row.search, view.exclude)) &&
      (view.status !== "over" || Number(row.remaining) < 0));

  function failed(error: unknown) {
    if (error instanceof ApiError && error.status === 409) return "Open the Sankey builder to edit this target.";
    if (outcomeUnknown(error)) {
      setUncertain(true);
      onChanged();
    }
    return failure(error, "This budget couldn’t be saved. Check the details and try again.", true);
  }

  function create(propose: boolean) {
    setNotice("");
    void action.run("create", async () => {
      const result = await api.createBudget(householdId, { propose, name: "Monthly budget", currency });
      onSelect(result.id);
      setEditing(!propose);
      setNotice(propose ? "Created monthly targets from the last 90 days of spending." : "Budget created. Choose a category to set a target.");
      onChanged();
    }, failed);
  }

  function save() {
    if (splitTarget) return;
    const amount = validGoalAmount(target);
    if (!amount || !category || !budget) return action.setError("Choose a category and enter a positive amount.");
    void action.run("save", async () => {
      const old = budget.categories.find((c) => c.category_id === category);
      await api.setBudgetTarget(budget.id, category, amount, old?.rollover ?? true);
      setEditing(false);
      setNotice(`Saved ${names[category]} target.`);
      onChanged();
    }, failed);
  }

  return (
    <>
      <Notice info message={notice} />
      <Notice message={categories.error} retry={categories.refresh} />
      {budgets.length > 1 && <View style={ui.row}>{budgets.map((item, i) => (
        <Choice key={item.id} label={`${item.name} (${budgets.length - i})`} selected={item.id === budget?.id}
          disabled={locked || editing} onPress={() => { onSelect(item.id); setNotice(""); }} />
      ))}</View>}
      {!editing && <Action label="Sankey builder"
        hint="Set your monthly total, then split and label allocations."
        disabled={builderLocked}
        onPress={() => { setNotice(""); action.setError(""); setBuilding(true); }} />}
      {building && <BudgetBuilder householdId={householdId} currency={currency} budget={budget} names={names}
        onClose={(refresh) => { setBuilding(false); if (refresh) onChanged(); }}
        onSaved={(saved) => {
          setBuilding(false);
          onSelect(saved.id);
          setNotice("Monthly budget saved.");
          setView(initial);
          onChanged();
        }} />}
      {budget && <>
        <Text style={ui.heading} accessibilityRole="header">Monthly targets</Text>
        {budget.period_start && budget.period_end && <Text style={ui.detail}>
          {dayLabel(budget.period_start)} to {dayLabel(budget.period_end)}
        </Text>}
        <Segments value={view.chart} values={["list", "bar", "pie"] as const}
          onChange={(chart) => setView({ ...view, chart })} />
        <ViewControls scope="budget" value={view} labels={[...Object.values(names), ...targets.flatMap((t) => t.breakdown.map((p) => p.label))]} reset={initial}
          onChange={setView} disabled={locked} />
        {view.chart !== "list" && <Amounts currency={currency} pie={view.chart === "pie"} title="Target amounts"
          values={rows.map((row) => ({ name: row.name, amount: row.target }))} />}
        {rows.length ? <View style={ui.paper}>
          {rows.map((c) => {
            const over = Number(c.remaining) < 0;
            const percent = Number(c.target) > 0 ? Number(c.actual) / Number(c.target) * 100 : over ? 100 : 0;
            return (
              <View style={ui.entry} key={c.category_id}>
                <View style={ui.between}>
                  <Text style={ui.title}>{c.name}</Text>
                  <Text style={[ui.amount, over && { color: colors.danger }]}>
                    {money(Math.abs(Number(c.remaining)), currency)} {over ? "over" : "left"}
                  </Text>
                </View>
                <Progress value={percent} label={c.name} danger={over} />
                <Text style={ui.detail}>{money(c.actual, currency)} of {money(c.target, currency)}</Text>
                {c.breakdown.map((part) => (
                  <View accessible key={part.label} style={ui.between}>
                    <Text style={[ui.detail, { flexShrink: 1 }]}>{part.label}</Text>
                    <Text style={[ui.detail, { fontVariant: ["tabular-nums"] }]}>{money(part.amount, currency)}</Text>
                  </View>
                ))}
              </View>
            );
          })}
        </View> : <Text style={ui.detail}>{budget.categories.length ? "No targets match these filters." : "Set a target for your first category."}</Text>}
        {editing ? <View style={ui.form}>
          <Text style={ui.title}>Choose a category</Text>
          <View style={ui.row}>
            {categories.data?.map((c) => <Choice key={c.id} label={c.name} selected={category === c.id} disabled={action.busy}
              onPress={() => {
                setCategory(c.id);
                setTarget(String(budget.categories.find((b) => b.category_id === c.id)?.target ?? ""));
                action.setError("");
              }} />)}
          </View>
          {splitTarget ? <>
            <Text style={ui.detail}>Edit this category’s splits in the Sankey builder.</Text>
            <Action label="Sankey builder" disabled={builderLocked} onPress={() => {
              setEditing(false);
              setBuilding(true);
            }} />
          </> : <>
            <Field label={`Monthly target in ${currency}`} value={target} editable={!action.busy}
              keyboardType="decimal-pad" onChangeText={setTarget} />
            {category && budget.planned_amount && revisedTotal > Math.round(Number(budget.planned_amount) * 100) &&
              <Text style={ui.detail}>This raises your monthly total to {money(revisedTotal / 100, currency)}.</Text>}
            <Action label="Save target" onPress={save} disabled={locked} busy={action.pending === "save"} />
          </>}
          <Link label="Cancel" disabled={action.busy} onPress={() => { setEditing(false); action.setError(""); }} />
        </View> : <Action label="Set category target" onPress={() => {
          setEditing(true); setCategory(""); setTarget(""); setNotice("");
        }} disabled={locked} />}
      </>}
      <Notice message={action.error} />
      {uncertain && <Link label="I’ve checked the budget" disabled={disabled}
        onPress={() => { setUncertain(false); action.setError(""); }} />}
      {!budget && !disabled && <Action secondary label="Start a blank budget" onPress={() => create(false)} disabled={locked} />}
      {!editing && <Action secondary label={budget ? "Create another budget from history" : "Use 90 days of spending"}
        disabled={locked} busy={action.pending === "create"} onPress={() => create(true)} />}
    </>
  );
}
