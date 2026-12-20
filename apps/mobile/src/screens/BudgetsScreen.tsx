import { useCallback, useState } from "react";
import { Text, View } from "react-native";
import { api } from "../api";
import { Action, Choice, Notice, Page, Progress, ui } from "../components/Ledger";
import { CategoryIcon } from "../components/ui";
import { dayLabel } from "../mobile";
import { colors, money } from "../theme";
import { failure, useAction, useData } from "./data";

export function BudgetsScreen({ householdId }: { householdId: string }) {
  const [currency, setCurrency] = useState("CAD");
  const [selected, setSelected] = useState("");
  const [notice, setNotice] = useState("");
  const create = useAction();
  const resource = useData(useCallback(async () => {
    const [all, spending, categories] = await Promise.all([
      api.listBudgets(householdId),
      api.getSpendingByCategory(householdId, 30, currency),
      api.listCategories(householdId),
    ]);
    const budgets = all.filter((b) => b.currency === currency).reverse();
    const current = budgets.find((b) => b.id === selected) ?? budgets[0];
    const budget = current ? await api.getBudget(current.id) : undefined;
    return {
      budget, budgets, spending,
      currencies: [...new Set(["CAD", "USD", ...all.map((b) => b.currency)])],
      categories: Object.fromEntries(categories.map((c) => [c.id, c.name])),
    };
  }, [householdId, currency, selected]), `${currency}/${selected}`);

  function propose() {
    if (!resource.data || resource.busy || resource.error) return;
    setNotice("");
    void create.run("propose", async () => {
      const result = await api.createBudget(householdId, { propose: true, name: "Monthly budget", currency });
      setNotice("Budget created from the last 90 days of spending.");
      setSelected(result.id);
    }, (error) => {
      void resource.refresh();
      return failure(error, "This budget couldn’t be created. Check your spending history.", true);
    });
  }

  const { budget, budgets = [], currencies = ["CAD", "USD"], categories, spending } = resource.data ?? {};
  return (
    <Page title="Budgets" subtitle="Compare monthly targets with spending in the same currency."
      resource={resource} blocked={create.busy}>
      <View style={ui.row}>
        {currencies.map((code) => <Choice label={code} key={code} selected={currency === code}
          disabled={create.busy} onPress={() => {
            setCurrency(code);
            setSelected("");
            create.setError("");
            setNotice("");
          }} />)}
      </View>
      {budgets.length > 1 && <View style={ui.row}>
        {budgets.map((b, i) => (
          <Choice key={b.id} label={`${b.name} (${budgets.length - i})`} selected={b.id === budget?.id}
            onPress={() => { setSelected(b.id); setNotice(""); }} disabled={create.busy} />
        ))}
      </View>}
      <Notice info message={notice} />
      <Notice message={create.error} />
      {budget && (
        <View style={{ gap: 7 }}>
          <Text style={ui.heading} accessibilityRole="header">{budget.name}</Text>
          {budget.period_start && budget.period_end &&
            <Text style={ui.detail}>{dayLabel(budget.period_start)} to {dayLabel(budget.period_end)}</Text>}
          {budget.categories.length ? (
            <View style={ui.paper}>
              {budget.categories.map((c) => {
                const name = categories?.[c.category_id] ?? "Category";
                const over = Number(c.remaining) < 0;
                const percent = Number(c.target) > 0 ? Number(c.actual) / Number(c.target) * 100 : over ? 100 : 0;
                return (
                  <View style={ui.entry} key={c.category_id}>
                    <View style={ui.between}>
                      <Text style={ui.title}>{name}</Text>
                      <Text style={[ui.amount, over && { color: colors.danger }]}>
                        {money(Math.abs(Number(c.remaining)), currency)} {over ? "over" : "left"}
                      </Text>
                    </View>
                    <Progress value={percent} label={name} danger={over} />
                    <Text style={ui.detail}>{money(c.actual, currency)} of {money(c.target, currency)}</Text>
                  </View>
                );
              })}
            </View>
          ) : <Text style={ui.detail}>This budget has no targets. Add categorized spending before creating a new one.</Text>}
        </View>
      )}
      {!budget && <Text style={ui.body}>No budget in {currency} yet. Use the last 90 days of spending to set monthly targets.</Text>}
      <Action label={budget ? "Create another budget from history" : "Create budget from history"}
        onPress={propose} secondary={!!budget} busy={create.busy} disabled={resource.busy || !!resource.error} />
      <Text style={ui.heading} accessibilityRole="header">Spending in the last 30 days</Text>
      {spending?.length ? (
        <View style={ui.paper}>{spending.map((s) => (
          <View style={[ui.entry, ui.row]} key={s.category_id ?? s.name}>
            <CategoryIcon name={s.name} />
            <Text style={[ui.title, { flexGrow: 1, flexBasis: 97 }]}>{s.name}</Text>
            <Text style={[ui.amount, { marginLeft: "auto" }]}>{money(s.amount, currency)}</Text>
          </View>
        ))}</View>
      ) : <Text style={ui.detail}>No spending in {currency} during this period.</Text>}
    </Page>
  );
}
