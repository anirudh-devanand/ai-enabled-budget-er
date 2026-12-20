import { useCallback, useRef, useState } from "react";
import { Keyboard, Text, TextInput, View } from "react-native";
import type { PlanResponse } from "@woney/api-client";
import { api } from "../api";
import { Action, Choice, Field, GoalLine, Link, Notice, Page, ui } from "../components/Ledger";
import { validGoalAmount } from "../mobile";
import { money } from "../theme";
import { failure, useAction, useData } from "./data";

export function GoalsScreen({ householdId, onChanged }: { householdId: string; onChanged: () => void }) {
  const resource = useData(useCallback(() => api.listGoals(householdId), [householdId]));
  const [newGoal, setNewGoal] = useState(false);
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const [currency, setCurrency] = useState("CAD");
  const [notice, setNotice] = useState("");
  const [plan, setPlan] = useState<PlanResponse>();
  const nameInput = useRef<TextInput>(null);
  const targetInput = useRef<TextInput>(null);
  const action = useAction();

  function create() {
    if (action.busy) return;
    if (!name.trim()) {
      action.setError("Give this goal a name.");
      nameInput.current?.focus();
      return;
    }
    const value = validGoalAmount(target);
    if (!value) {
      action.setError("Enter a positive target amount with up to two decimal places.");
      targetInput.current?.focus();
      return;
    }
    Keyboard.dismiss();
    void action.run("create", async () => {
      const goal = await api.createGoal(householdId, name.trim(), value, undefined, { currency });
      setName("");
      setTarget("");
      setNewGoal(false);
      setNotice(`Saved ${goal.name}.`);
      onChanged();
    }, (e) => {
      void resource.refresh();
      return failure(e, "Couldn’t create this goal. Check your entries.", true);
    });
  }

  function build(id: string) {
    setNotice("");
    setPlan(undefined);
    void action.run(id, async () => setPlan(await api.buildPlan(id)),
      (e) => failure(e, "Couldn’t build the plan. Check this goal and try again.", true));
  }

  const editing = newGoal || resource.data?.length === 0;
  return (
    <Page title="Goals" resource={resource} blocked={action.busy}>
      <Notice message={notice} info />
      {editing ? (
        <View style={ui.form}>
          <Text style={ui.heading} accessibilityRole="header">New goal</Text>
          <Field label="Goal name" placeholder="Emergency fund" maxLength={120} value={name}
            onChangeText={(text) => { setName(text); action.setError(""); }}
            editable={!action.busy} ref={nameInput} onSubmitEditing={() => targetInput.current?.focus()} returnKeyType="next" />
          <View style={ui.row}>
            {["CAD", "USD"].map((code) => <Choice label={code} key={code} selected={code === currency}
              disabled={action.busy} onPress={() => setCurrency(code)} />)}
          </View>
          <Field label={`Target amount in ${currency}`} placeholder="0.00" ref={targetInput} value={target}
            editable={!action.busy} onChangeText={(text) => { setTarget(text); action.setError(""); }}
            keyboardType="decimal-pad" onSubmitEditing={create} returnKeyType="done" />
          <Notice message={action.error} />
          <Action label="Save goal" onPress={create} busy={action.pending === "create"} disabled={action.busy || resource.busy} />
          {!!resource.data?.length && <Link label="Cancel" onPress={() => {
            setNewGoal(false); action.setError("");
          }} disabled={action.busy} />}
        </View>
      ) : (
        <>
          <Action label="New goal" disabled={action.busy} onPress={() => {
            setNewGoal(true); setNotice(""); action.setError("");
          }} />
          <Notice message={action.error} />
        </>
      )}
      {resource.data?.map((goal) => (
        <View style={ui.form} key={goal.id}>
          <GoalLine goal={goal} />
          {goal.status === "active" ?
            <Action label={goal.id === plan?.goal_id ? "Update plan" : "Build plan"} secondary
              busy={action.pending === goal.id} onPress={() => build(goal.id)} disabled={action.busy || !!editing} /> :
            <Text style={ui.detail}>{goal.status === "completed" ? "Completed" : "Paused"}</Text>}
          {plan?.goal_id === goal.id && (
            <>
              <Text style={ui.heading} accessibilityRole="header">Your plan</Text>
              <Text style={ui.body}>{plan.summary}</Text>
              <Text style={ui.amount}>{money(plan.monthly_surplus_needed, goal.currency)} needed per month</Text>
              {plan.items.map((item) => (
                <View key={item.id} style={ui.entry}>
                  <Text style={ui.title}>{item.action === "save" ? "Save" : "Reduce spending by"} {money(item.amount, goal.currency)}</Text>
                  <Text style={ui.detail}>{item.rationale}</Text>
                </View>
              ))}
            </>
          )}
        </View>
      ))}
    </Page>
  );
}
