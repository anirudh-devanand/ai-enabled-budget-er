import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import type { BudgetDetailResponse, GoalResponse } from "@woney/api-client";
import { api } from "../api";
import { Link, Notice, Page, Progress, ui } from "../components/Ledger";
import { Segments } from "../components/ViewControls";
import { colors, money } from "../theme";
import { BudgetsScreen } from "./BudgetsScreen";
import { GoalsScreen } from "./GoalsScreen";
import { useData } from "./data";

type Section = "budget" | "goals";

export function PlanScreen({ householdId, section, onSection, onChanged }: {
  householdId: string; section: Section; onSection: (value: Section) => void; onChanged: () => void;
}) {
  const [currency, setCurrency] = useState("CAD");
  const [selection, select] = useState("");
  const goals = useData(useCallback(() => api.listGoals(householdId), [householdId]));
  const budgets = useData(useCallback(() => api.listBudgets(householdId), [householdId]));
  const list = budgets.data?.filter((item) => item.currency === currency).reverse() ?? [];
  const id = list.find((b) => b.id === selection)?.id ?? list[0]?.id;
  const detail = useData(useCallback(async () => id ? api.getBudget(id) : null, [id]), id ?? "");
  const currencies = [...new Set(["CAD", "USD", ...[...goals.data ?? [], ...budgets.data ?? []].map((g) => g.currency)])];
  const matching = goals.data?.filter((goal) => goal.currency === currency);
  function refresh() {
    void goals.refresh();
    void budgets.refresh();
    void detail.refresh();
  }
  const problem = goals.error || budgets.error || detail.error;
  const busy = goals.busy || budgets.busy || detail.busy;
  return (
    <Page title="Plan">
      <View style={ui.between}>
        <Segments values={["budget", "goals"] as const} labels={{ budget: "Budgets" }} value={section} onChange={onSection} />
        <Segments values={currencies} value={currency} onChange={setCurrency} />
      </View>
      <Notice message={problem} retry={refresh} />
      {busy && <Text accessibilityLiveRegion="polite" style={ui.detail}>Refreshing your plan…</Text>}
      {!problem && !busy && <Summary goals={matching ?? []} budget={detail.data} currency={currency} />}
      <View style={section !== "budget" ? { display: "none" } : { gap: 15 }}>
        <BudgetsScreen key={currency} householdId={householdId} currency={currency} budgets={list}
          budget={detail.data} onSelect={select} onChanged={onChanged} disabled={busy || !!budgets.error || !!detail.error} />
      </View>
      <View style={section !== "goals" ? { display: "none" } : { gap: 15 }}>
        <GoalsScreen key={currency} householdId={householdId} currency={currency} goals={matching}
          onChanged={onChanged} disabled={goals.busy || !!goals.error} />
      </View>
      <Link label="Refresh plan" onPress={refresh} disabled={busy} />
    </Page>
  );
}

function Summary({ goals, budget, currency }: {
  goals: GoalResponse[]; budget?: BudgetDetailResponse | null; currency: string;
}) {
  const current = goals.filter((g) => g.status === "active");
  const remaining = budget?.categories.reduce((sum, c) => sum + Math.round(Number(c.remaining) * 100), 0);
  const unassigned = budget?.planned_amount == null ? null :
    budget.categories.reduce((left, c) => left - Math.round(Number(c.target) * 100), Math.round(Number(budget.planned_amount) * 100));
  const activeTarget = current.reduce((sum, g) => sum + Math.round(Number(g.target_amount) * 100), 0);
  const saved = current.reduce((sum, g) => sum + Math.round(Number(g.current_amount) * 100), 0);
  const over = (remaining ?? 0) < 0;
  return (
    <View style={ui.form}>
      {budget && budget.categories.length && remaining != null ? (
        <View accessible style={{ gap: 4 }}>
          <Text style={ui.detail}>{budget.name} · {over ? "Over budget" : unassigned ? "Left in targets" : "Left this month"}</Text>
          <Text style={[ui.mast, { fontVariant: ["tabular-nums"], fontSize: 28, color: over ? colors.danger : colors.text }]}>
            {money(Math.abs(remaining) / 100, currency)}
          </Text>
          {unassigned != null && unassigned > 0 && <Text style={ui.detail}>
            {money(unassigned / 100, currency)} unassigned from {money(budget.planned_amount, currency)}
          </Text>}
        </View>
      ) : <Text style={ui.detail}>No monthly targets in {currency}</Text>}
      {!!activeTarget ? (
        <View style={[ui.entry, { paddingBottom: 0 }]}>
          <Text style={ui.title}>{current.length} active {current.length === 1 ? "goal" : "goals"}</Text>
          <Progress label="Active goal progress" value={100 * saved / activeTarget} />
          <Text style={ui.detail}>{money(saved / 100, currency)} of {money(activeTarget / 100, currency)}</Text>
        </View>
      ) : <Text style={ui.detail}>No active goals in {currency}</Text>}
    </View>
  );
}
