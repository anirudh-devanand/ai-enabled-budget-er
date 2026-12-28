import { useEffect, useRef, useState } from "react";
import { Keyboard, Pressable, ScrollView, Text, type TextInput, View } from "react-native";
import { budgetBalance, parseBudgetAmount, type BudgetBranch, type BudgetDraft, type BudgetOperation } from "@woney/api-client";
import { Action, Choice, Field, Link, Notice, Progress, ui } from "../components/Ledger";
import { Segments } from "../components/ViewControls";
import { colors, money } from "../theme";

type Mode = "total" | "add" | "edit" | "split" | "move";
const submitLabels = { total: "Set monthly total", add: "Add allocation", edit: "Apply changes", split: "Split allocation", move: "Move amount" };
const valueOf = (cents: number) => cents > 0 ? (cents / 100).toFixed(2) : "";

export function AllocationEditor({ draft, panel, names, currency, apply, error, setError, setDirty, leaveForm }: {
  draft: BudgetDraft; panel: "add" | "total" | BudgetBranch; names: Record<string, string>; currency: string;
  apply: (op: BudgetOperation) => void; error: string; setError: (value: string) => void;
  setDirty: (dirty: boolean) => void; leaveForm: (next: () => void) => void;
}) {
  const branch = typeof panel === "string" ? undefined : panel;
  const [mode, setMode] = useState<Mode>(typeof panel === "string" ? panel : "edit");
  const [categoryId, setCategoryId] = useState(branch?.categoryId ?? "");
  const [label, setLabel] = useState(branch?.label ?? "");
  const [amount, setAmount] = useState(valueOf(branch?.cents ?? (mode === "total" ? draft.total : 0)));
  const [to, setTo] = useState("");
  const amountField = useRef<TextInput>(null);
  const labelField = useRef<TextInput>(null);
  const left = budgetBalance(draft);
  const cents = parseBudgetAmount(amount);
  const moving = mode === "move";
  const splitting = mode === "split";
  const total = mode === "total";
  const available = branch?.cents ?? left;
  const category = branch && names[branch.categoryId];
  const destination = draft.branches.find((b) => b.id === to);
  const after = total ? left + (cents ?? 0) - draft.total
    : (moving || splitting) ? available - (cents ?? 0) : left + (branch?.cents ?? 0) - (cents ?? 0);
  const format = (value: number) => money(value / 100, currency);
  const dirty = !!to || categoryId !== (branch?.categoryId ?? "") ||
    label !== (mode === "edit" ? branch?.label : "") ||
    amount !== valueOf(total ? draft.total : mode === "edit" ? available : 0);
  useEffect(() => { setDirty(dirty); }, [dirty, setDirty]);

  function switchMode(next: "edit" | "split" | "move") {
    if (mode === next || !branch) return;
    leaveForm(() => {
      Keyboard.dismiss();
      setMode(next);
      setAmount(next === "edit" ? valueOf(branch.cents) : "");
      setLabel(next === "edit" ? branch.label : "");
      setCategoryId(branch.categoryId);
      setTo("");
      setError("");
    });
  }

  function chooseCategory(id: string) {
    if (!label || label === names[categoryId]) setLabel(names[id]);
    setCategoryId(id);
    setError("");
  }

  function submit() {
    if (!cents) {
      setError("Enter a positive amount with up to two decimal places.");
      amountField.current?.focus();
      return;
    }
    if (!total && !moving && !label.trim()) {
      setError("Give this allocation a label.");
      labelField.current?.focus();
      return;
    }
    if (total) apply({ type: "total", cents });
    else if (!branch) apply({ type: "add", categoryId, label, cents });
    else if (moving) apply({ type: "move", id: branch.id, to, cents });
    else apply({ type: splitting ? "split" : "edit", id: branch.id, categoryId, label, cents });
  }

  return (
    <ScrollView contentContainerStyle={ui.sheet} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag">
      <View style={{ gap: 4 }}>
        <Text style={ui.heading} accessibilityRole="header">{branch?.label ?? (total ? "Monthly total" : "Add allocation")}</Text>
        <Text style={ui.detail}>{branch ? (category && category !== branch.label ? category + " · " : "") + format(branch.cents)
          : total ? "Choose how much to budget this month. You can leave part of it unassigned."
          : left >= 0 ? format(left) + " left to assign" : format(-left) + " over budget"}</Text>
      </View>
      {branch && <Segments values={["edit", "split", "move"] as const}
        value={splitting ? "split" : moving ? "move" : "edit"} onChange={switchMode} />}
      {moving && draft.branches.length < 2 ? <Text style={ui.detail}>
        Add another allocation first, or choose Split to make one from this amount.
      </Text> : <View style={ui.form}>
        {moving ? <Picker label="Move to" value={to} options={draft.branches.filter((b) => b.id !== branch?.id)
          .map((b) => [b.id, b.label])} change={(id) => { setTo(id); setError(""); }} /> :
          !total && <>
            <Picker label="Category" value={categoryId} options={Object.entries(names)} change={chooseCategory} />
            <Field label={splitting ? "New label" : "Label"} ref={labelField} value={label}
              onChangeText={(text) => { setLabel(text); setError(""); }} placeholder={splitting ? "e.g. Work lunches" : "Name this allocation"} />
          </>}
        <Field label={(splitting ? "Amount to split" : moving ? "Amount to move" : "Amount") + " in " + currency}
          ref={amountField} keyboardType="decimal-pad" value={amount} placeholder="0.00" selectTextOnFocus
          onChangeText={(text) => { setAmount(text); setError(""); }} onSubmitEditing={submit} />
        {(splitting || moving || mode === "add") && available > 0 && <View style={ui.row}>
          {(splitting ? [25, 50, 75] : [25, 50, 100]).map((p) => {
            const part = Math.round(available * p / 100);
            if (!part || (splitting && part >= available)) return null;
            return <Choice key={p} selected={cents === part} label={p === 100 ? "All" : p + "%"}
              onPress={() => { setAmount(valueOf(part)); setError(""); }} />;
          })}
        </View>}
        {cents != null && <View style={{ gap: 8 }} accessibilityLiveRegion="polite">
          {(moving || splitting) && branch ? <>
            {available > 0 && <Progress label={"Share remaining in " + branch.label} value={100 * after / available} />}
            <Text style={[ui.detail, after < 0 && { color: colors.danger }]}>
              {after < 0 ? "Only " + format(available) + " is available."
                : !after && moving ? "Moving the full amount merges these allocations."
                : !after ? "Leave at least one cent in the original allocation."
                : format(after) + " stays in " + branch.label + "."}
            </Text>
            {after >= 0 && moving && destination &&
              <Text style={ui.detail}>{destination.label} will have {format(destination.cents + cents)}.</Text>}
          </> : <Text style={[ui.detail, after < 0 && { color: colors.danger }]}>
            {format(Math.abs(after))}{after < 0 ? " over budget" : " left to assign"}
          </Text>}
        </View>}
        <Notice message={error} />
        <Action label={submitLabels[mode]} onPress={submit} />
      </View>}
      {branch && mode === "edit" && <Link label="Remove allocation" hint="Returns the amount to your unassigned budget"
        onPress={() => apply({ type: "remove", id: branch.id })} />}
    </ScrollView>
  );
}

function Picker({ label, value, options, change }: {
  label: string; value: string; options: [string, string][]; change: (id: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const current = options.find(([id]) => id === value)?.[1];
  return (
    <View style={{ gap: 6 }}>
      <Text style={ui.title}>{label}</Text>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
        accessibilityLabel={label + ", " + (current ?? "Choose an option")}
        onPress={() => { Keyboard.dismiss(); setOpen(!open); }} style={[ui.field, ui.between]}>
        <Text style={[ui.body, ui.grow]}>{current ?? "Choose"}</Text>
        <Text style={ui.link}>{open ? "Close" : current ? "Change" : "Select"}</Text>
      </Pressable>
      {open && <View style={ui.row}>
        {options.map(([id, name]) => <Choice key={id} label={name} selected={id === value}
          onPress={() => { change(id); setOpen(false); }} />)}
      </View>}
    </View>
  );
}
