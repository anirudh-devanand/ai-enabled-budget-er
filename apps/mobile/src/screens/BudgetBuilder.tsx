import { useRef, useState } from "react";
import {
  Alert, Keyboard, KeyboardAvoidingView, Modal, Platform, Pressable, ScrollView,
  StyleSheet, Text, useWindowDimensions, View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import Svg, { Path, Rect } from "react-native-svg";
import {
  ApiError, budgetBalance, budgetDraft, budgetFlow, budgetHistory, budgetPlanRequest, stepBudget,
  type BudgetBranch, type BudgetDetailResponse, type BudgetDraft, type BudgetOperation,
} from "@woney/api-client";
import { api } from "../api";
import { Action, Link, Notice, ui } from "../components/Ledger";
import { colors, money } from "../theme";
import { AllocationEditor } from "./AllocationEditor";
import { failure, outcomeUnknown, useAction } from "./data";

type Panel = "total" | "add" | BudgetBranch;
type Props = {
  budget?: BudgetDetailResponse | null;
  currency: string;
  householdId: string;
  names: Record<string, string>;
  onClose: (refresh: boolean) => void;
  onSaved: (budget: BudgetDetailResponse) => void;
};

export function BudgetBuilder({ budget, names, householdId, currency, onClose, onSaved }: Props) {
  // A background refresh must never change the base revision beneath a draft.
  const [base] = useState(budget);
  const [history, setHistory] = useState(() => budgetHistory(budgetDraft(base, names)));
  const draft = history.present;
  const left = budgetBalance(draft);
  const [panel, setPanel] = useState<Panel | null>(draft.total ? null : "total");
  const [dirty, setDirty] = useState(false);
  const [review, setReview] = useState(false);
  const [error, setError] = useState("");
  const action = useAction();
  const locked = action.busy || review;
  const chart = useRef<ScrollView>(null);
  const reveal = useRef<number | "end" | null>(null);

  function leaveForm(next: () => void) {
    if (!dirty) return next();
    Alert.alert("Discard this edit?", "Your earlier changes will stay in the draft.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Discard edit", style: "destructive", onPress: () => { setDirty(false); next(); } },
    ]);
  }

  function close() {
    if (action.busy) return;
    if (panel) {
      leaveForm(() => {
        Keyboard.dismiss();
        setPanel(null);
        setError("");
      });
      return;
    }
    if (!history.past.length) return onClose(review);
    Alert.alert("Close this draft?", "Any unsaved changes will be lost.", [
      { text: "Keep editing", style: "cancel" },
      { text: "Close draft", style: "destructive", onPress: () => onClose(review) },
    ]);
  }

  function apply(op: BudgetOperation | "undo" | "redo") {
    if (locked) return;
    try {
      setHistory(stepBudget(history, op));
      setDirty(false);
      action.setError("");
      setError("");
      Keyboard.dismiss();
      setPanel(null);
      if (typeof op !== "string" && op.type === "add") reveal.current = "end";
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check the amount and label.");
    }
  }

  function save() {
    if (locked) return;
    let request;
    try {
      request = budgetPlanRequest(draft, householdId, currency, base);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check the allocations.");
      return;
    }
    void action.run("save", async () => onSaved(await api.saveBudgetPlan(request)), (e) => {
      if (e instanceof ApiError && e.status === 409) {
        setReview(true);
        return "This budget changed since you opened it. Refresh the saved plan before editing again.";
      }
      if (outcomeUnknown(e)) {
        setReview(true);
        return "We couldn’t confirm the save. Check your saved budget before trying again.";
      }
      return failure(e, "Couldn’t save this budget. Check the labels and amounts, then try again.", true);
    });
  }

  const blocked = !draft.branches.length || left < 0 || !draft.total;
  return (
    <Modal visible onRequestClose={close} presentationStyle="fullScreen">
      <SafeAreaView style={[ui.grow, { backgroundColor: colors.bg }]} accessibilityViewIsModal>
        <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={ui.grow}>
          <View style={[ui.between, styles.bar]}>
            <Link label={panel ? "Back" : "Cancel"} disabled={action.busy} onPress={close} />
            {!panel && <View style={ui.row}>
              <Link label="Undo" disabled={locked || !history.past.length} onPress={() => apply("undo")} />
              <Link label="Redo" disabled={locked || !history.future.length} onPress={() => apply("redo")} />
            </View>}
          </View>
          {panel ? (
            <AllocationEditor draft={draft} panel={panel} names={names} currency={currency} apply={apply}
              error={error} setError={setError} setDirty={setDirty} leaveForm={leaveForm} />
          ) : <>
            <ScrollView ref={chart} contentContainerStyle={[ui.sheet, { paddingBottom: 14 }]}
              onContentSizeChange={() => {
                // Keep the affected branch in view when returning to a long diagram.
                if (reveal.current === "end") chart.current?.scrollToEnd({ animated: false });
                else if (reveal.current != null) chart.current?.scrollTo({ y: reveal.current, animated: false });
                reveal.current = null;
              }}>
              <Pressable accessibilityRole="button" accessibilityHint="Change monthly total" disabled={locked}
                style={({ pressed }) => [ui.between, pressed && { opacity: 0.65 }]} onPress={() => setPanel("total")}>
                <View style={{ flexShrink: 1 }}>
                  <Text style={ui.detail}>{base?.name ?? "Monthly budget"} · Total</Text>
                  <Text style={[ui.mast, styles.total]}>{money(draft.total / 100, currency)}</Text>
                </View>
                <Text style={ui.link}>{draft.total ? "Change" : "Set total"}</Text>
              </Pressable>
              <View style={[ui.form, { padding: 13, gap: 8 }]}>
                <View style={ui.between}>
                  <Text accessibilityRole="header" style={ui.heading}>Sankey budget</Text>
                <Link label="Add allocation" disabled={locked || !draft.total} onPress={() => setPanel("add")} />
                </View>
                <Text style={ui.detail}>{!draft.total ? "Set your total to start." : draft.branches.length
                  ? "Tap a ribbon or label to edit, split or move its amount."
                  : "Tap Unassigned to add your first allocation."}</Text>
                <Diagram draft={draft} names={names} currency={currency} disabled={locked} open={(next, y) => {
                  reveal.current = y;
                  setPanel(next);
                }} />
              </View>
              <Text style={ui.caption}>Your changes stay in this draft until you save. Spending is tracked by category.</Text>
            </ScrollView>
            <View style={styles.footer}>
              <View accessible accessibilityLiveRegion="polite" style={ui.between}>
                <Text style={ui.title}>{left < 0 ? "Over budget" : "Left to assign"}</Text>
                <Text style={[ui.amount, left < 0 && { color: colors.danger }]}>{money(Math.abs(left) / 100, currency)}</Text>
              </View>
              <Notice message={error || action.error} />
              {review ? <Action label="Close and refresh plan" onPress={close} /> :
                <Action label="Save budget" disabled={blocked || locked} onPress={save} busy={action.busy} />}
            </View>
          </>}
        </KeyboardAvoidingView>
      </SafeAreaView>
    </Modal>
  );
}

function Diagram({ draft, names, currency, disabled, open }: {
  draft: BudgetDraft; names: Record<string, string>; currency: string; disabled: boolean; open: (panel: Panel, y: number) => void;
}) {
  const { fontScale, width } = useWindowDimensions();
  const rowHeight = Math.ceil(Math.max(60, 60 * fontScale));
  const flow = budgetFlow(draft, 120, rowHeight);
  function select(index: number) {
    if (!disabled) open(draft.branches[index] ?? (draft.total ? "add" : "total"), Math.max(0, (index - 1) * rowHeight));
  }
  return (
    <View style={{ flexDirection: "row", alignItems: "center" }}>
      <View style={{ width: width / fontScale < 350 ? "28%" : "40%" }}
        accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
        <Svg accessible={false} width="100%" height={flow.height} viewBox={`0 0 120 ${flow.height}`} preserveAspectRatio="none">
          {flow.rows.map((r, i) => r.path ? <Path key={r.id} d={r.path} fill={r.color}
            fillOpacity={r.unassigned ? 0.25 : 0.54} onPress={() => select(i)} /> : null)}
          {flow.rows.map((r, i) => <Rect key={r.id + "-bar"} x={115} y={r.y - r.thickness / 2}
            width={5} height={r.thickness} fill={r.color} onPress={() => select(i)} />)}
          <Rect x={0} y={flow.sourceY} width={6} height={flow.sourceHeight} fill={colors.text}
            onPress={() => { if (!disabled) open("total", 0); }} />
        </Svg>
      </View>
      <View style={ui.grow}>
        {flow.rows.map((r, index) => {
          const amount = money(r.cents / 100, currency);
          const category = names[draft.branches[index]?.categoryId];
          const label = r.unassigned && draft.branches.some((b) => b.label.toLowerCase() === "unassigned")
            ? "Left to assign" : r.label;
          return (
            <Pressable key={r.id} accessibilityRole="button" disabled={disabled}
              accessibilityLabel={[label, category !== label && category, amount].filter(Boolean).join(", ")}
              accessibilityHint={r.unassigned ? "Add an allocation" : "Edit, split or move this allocation"}
              onPress={() => select(index)} style={({ pressed }) => [
                { height: rowHeight, justifyContent: "center", paddingLeft: 9 }, pressed && { backgroundColor: colors.accentSoft },
              ]}>
              <Text numberOfLines={1} style={ui.title}>{label}</Text>
              <Text adjustsFontSizeToFit numberOfLines={1} style={[ui.detail, { fontVariant: ["tabular-nums"] }]}>{amount}</Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { paddingHorizontal: 19, paddingTop: 4 },
  total: { fontVariant: ["tabular-nums"], fontSize: 28 },
  footer: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.borderStrong, gap: 10,
    paddingHorizontal: 19, paddingVertical: 13, backgroundColor: colors.card },
});
