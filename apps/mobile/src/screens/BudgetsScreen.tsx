import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { defaultView, matchesLabel, type BudgetDetailResponse, type BudgetResponse } from "@woney/api-client";
import { api } from "../api";
import { Action, Choice, Field, Link, Notice, Progress, ui } from "../components/Ledger";
import { Segments, ViewControls } from "../components/ViewControls";
import { dayLabel, validGoalAmount } from "../mobile";
import { colors, money } from "../theme";
import { failure, outcomeUnknown, useAction, useData } from "./data";
import { Amounts } from "./InsightsScreen";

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
  const initial = { ...defaultView(currency, 0), chart: "list" as const };
  const [view, setView] = useState<ReturnType<typeof defaultView>>(initial);
  const action = useAction();
  const locked = disabled || action.busy || uncertain;
  const names = Object.fromEntries((categories.data ?? []).map((c) => [c.id, c.name]));
  const rows = (budget?.categories ?? []).map((row) => ({ ...row, name: names[row.category_id] ?? "Category" }))
    .filter((row) => matchesLabel(row.name, view.query) && (!view.exclude || !matchesLabel(row.name, view.exclude)) &&
      (view.status !== "over" || Number(row.remaining) < 0));

  function failed(error: unknown) {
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
      {budget && <>
        <Text style={ui.heading} accessibilityRole="header">Monthly targets</Text>
        {budget.period_start && budget.period_end && <Text style={ui.detail}>
          {dayLabel(budget.period_start)} to {dayLabel(budget.period_end)}
        </Text>}
        <Segments value={view.chart} values={["list", "bar", "pie"] as const}
          onChange={(chart) => setView({ ...view, chart })} />
        <ViewControls scope="budget" value={view} labels={Object.values(names)} reset={initial}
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
                setTarget(budget.categories.find((b) => b.category_id === c.id)?.target ?? "");
                action.setError("");
              }} />)}
          </View>
          <Field label={`Monthly target in ${currency}`} value={target} editable={!action.busy}
            keyboardType="decimal-pad" onChangeText={setTarget} />
          <Action label="Save target" onPress={save} disabled={locked} busy={action.pending === "save"} />
          <Link label="Cancel" disabled={action.busy} onPress={() => { setEditing(false); action.setError(""); }} />
        </View> : <Action label="Set category target" onPress={() => {
          setEditing(true); setCategory(""); setTarget(""); setNotice("");
        }} disabled={locked} />}
      </>}
      <Notice message={action.error} />
      {uncertain && <Link label="I’ve checked the budget" disabled={disabled}
        onPress={() => { setUncertain(false); action.setError(""); }} />}
      {!budget && !disabled && <Action label="Start a blank budget" onPress={() => create(false)} disabled={locked} />}
      {!editing && <Action secondary label={budget ? "Create another budget from history" : "Use 90 days of spending"}
        disabled={locked} busy={action.pending === "create"} onPress={() => create(true)} />}
    </>
  );
}
