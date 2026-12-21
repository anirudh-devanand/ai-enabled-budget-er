import { useCallback, useMemo, useState } from "react";
import { Keyboard, Pressable, Text, View } from "react-native";
import { analyzeView, defaultView, suggestedCategory, type TransactionResponse, type ViewSpec } from "@woney/api-client";
import { api } from "../api";
import { Action, Choice, Field, Link, Notice, Page, TransactionLine, ui } from "../components/Ledger";
import { colors, money } from "../theme";
import { dayLabel } from "../mobile";
import { failure, outcomeUnknown, useAction, useData } from "./data";
import { currenciesFor, labelsFor } from "./InsightsScreen";
import { ViewControls } from "../components/ViewControls";

const pageSize = 25;

type Props = {
  householdId: string;
  onChanged: () => void;
  onConnect: () => void;
  onUpload: () => void;
  onInsights: (view: ViewSpec) => void;
};

export function TransactionsScreen({ householdId, onChanged, onConnect, onUpload, onInsights }: Props) {
  const [review, setReview] = useState(false);
  const initial = { ...defaultView("", 0), chart: "list" as const };
  const [view, setView] = useState<ViewSpec>(initial);
  const query = view.query;
  const [draft, setDraft] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState("");
  const [feedback, setFeedback] = useState("");
  const update = useAction();
  const resource = useData(useCallback(() => api.listAllTransactions(householdId), [householdId]));
  const all = resource.data ?? [];
  const rows = useMemo(() => analyzeView(review ? all.filter((row) => row.needs_review) : all, view).items,
    [all, review, view]);
  const list = { ...resource, data: resource.data && {
    items: rows.slice(offset, offset + pageSize), total: rows.length,
  } };
  const filtered = review || offset || JSON.stringify(view) !== JSON.stringify(initial);

  function change(next: ViewSpec) {
    if (next.chart !== "list") return onInsights(next);
    setView(next);
    setDraft(next.query);
    setOffset(0);
    setSelected("");
    setFeedback("");
  }

  function filter(text: string, needsReview: boolean, start = 0) {
    if (update.busy) return;
    Keyboard.dismiss();
    setSelected("");
    setFeedback("");
    setView({ ...view, query: text.trim(), compare: text.trim() === query ? view.compare : "" });
    setDraft(text.trim());
    setReview(needsReview);
    setOffset(start);
  }

  return (
    <Page title="Activity">
      <View style={ui.between}>
        <Link label="Upload documents" disabled={update.busy} onPress={onUpload} />
        <Link label="View chart" onPress={() => onInsights({ ...view, chart: "bar" })} />
      </View>
      <View style={{ gap: 10 }}>
        <Field label="Find a transaction" placeholder="Search merchants" returnKeyType="search"
          autoCorrect={false} value={draft} onChangeText={setDraft} editable={!update.busy}
          onSubmitEditing={() => filter(draft, review)} />
        <View style={ui.row}>
          <Choice label="All" selected={!review} disabled={update.busy} onPress={() => filter(draft, false)} />
          <Choice label="Needs review" selected={review} disabled={update.busy} onPress={() => filter(draft, true)} />
          <Link label="Search" disabled={update.busy} onPress={() => filter(draft, review)} />
        </View>
      </View>
      <ViewControls scope="activity" value={view} reset={initial} labels={labelsFor(all)}
        currencies={["", ...currenciesFor(all)]} disabled={update.busy} onChange={change} />
      <Notice message={feedback} info />
      <Notice message={list.error} retry={list.refresh} />
      {list.busy && <Text accessibilityLiveRegion="polite" style={ui.detail}>Loading transactions…</Text>}
      {list.data && !list.data.items.length && (
        <View style={ui.form}>
          <Text style={ui.title}>{filtered ? "No matching transactions" : "No transactions yet"}</Text>
          {filtered ?
            <Action label="Clear filters" secondary onPress={() => { change(initial); setReview(false); }} /> :
            <Action label="Connect an account" onPress={onConnect} />}
        </View>
      )}
      {list.data && list.data.items.length > 0 && (
        <>
          <Text style={ui.detail}>Select a transaction to change its category.</Text>
          <View style={ui.paper}>
            {list.data.items.map((item) => (
              <View key={item.id}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: selected === item.id }}
                  accessibilityLabel={[item.display_name, dayLabel(item.date), money(item.amount, item.currency), item.category_name,
                    item.needs_review && "Needs review"].filter(Boolean).join(", ")}
                  accessibilityHint={selected === item.id ? "Close category options" : "Choose the transaction category"}
                  disabled={update.busy} style={({ pressed }) => (pressed || item.id === selected) && { backgroundColor: colors.accentSoft }}
                  onPress={() => {
                    update.setError("");
                    setFeedback("");
                    setSelected(selected === item.id ? "" : item.id);
                  }}>
                  <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants">
                    <TransactionLine item={item} />
                  </View>
                </Pressable>
                {item.id === selected && (
                  <Correction householdId={householdId} item={item} action={update} onCancel={() => setSelected("")}
                    onSaved={(count) => {
                      setSelected("");
                      setFeedback(count ? `Category saved. ${count} matching transactions also updated.` : "Category saved.");
                      if (review && offset > 0 && list.data?.items.length === 1) setOffset(offset - pageSize);
                      onChanged();
                    }} />
                )}
              </View>
            ))}
          </View>
          {(offset > 0 || list.data.total > pageSize) && <View style={ui.between}>
            <Link label="Previous" disabled={offset === 0 || update.busy} onPress={() => filter(query, review, offset - pageSize)} />
            <Text style={ui.detail}>{offset + 1}–{offset + list.data.items.length} of {list.data.total}</Text>
            <Link label="Next" disabled={offset + pageSize >= list.data.total || update.busy}
              onPress={() => filter(query, review, offset + pageSize)} />
          </View>}
        </>
      )}
      <Action label="Refresh activity" secondary disabled={update.busy || list.busy} onPress={list.refresh} />
    </Page>
  );
}

function Correction({ householdId, item, onSaved, onCancel, action }: {
  householdId: string; item: TransactionResponse; onSaved: (count: number) => void;
  onCancel: () => void; action: ReturnType<typeof useAction>;
}) {
  const [category, setCategory] = useState(item.category_id);
  const [name, setName] = useState("");
  const [created, setCreated] = useState("");
  const [suggestion, setSuggestion] = useState("");
  function suggest() {
    if (uncertain || action.busy) return;
    setSuggestion("");
    void action.run("suggest", async () => {
      const answer = await api.suggestCategory(item.id);
      const found = categories.data?.find((c) => c.id === answer.category_id);
      if (!found) {
        setSuggestion("No reliable suggestion. Choose a category below.");
        return;
      }
      setCategory(found.id);
      const source = answer.source === "model" ? "AI" : answer.source === "rule" ? "Rule" : "Local";
      setSuggestion(`${source} suggestion · ${found.name}. ${found.id === item.category_id
        ? "This is the current category." : "Review the selection and save to apply it."}`);
    }, (e) => failure(e, "No suggestion is available. Choose a category below."));
  }
  function add() {
    if (uncertain || !name.trim()) return;
    void action.run("add", async () => {
      const custom = await api.createCategory(householdId, name.trim());
      setCategory(custom.id);
      setCreated(custom.name);
      setName("");
      await categories.refresh();
    }, (error) => {
      if (outcomeUnknown(error)) { setUncertain(true); void categories.refresh(); }
      return failure(error, "Use a different category name or choose one below.", true);
    });
  }
  const categories = useData(useCallback(() => api.listCategories(householdId), [householdId]));
  const [uncertain, setUncertain] = useState(false);

  function save() {
    if (!category || action.busy || uncertain) return;
    void action.run("save", async () => {
      const result = await api.correctTransaction(item.id, category);
      onSaved(result.reapplied_count);
    }, (e) => {
      const message = failure(e, "Couldn’t save this category. Choose another.", true);
      if (outcomeUnknown(e)) setUncertain(true);
      return message;
    });
  }

  return (
    <View style={{ paddingVertical: 13, gap: 10 }}>
      <Text style={ui.title}>Choose a category</Text>
      <Text style={ui.detail}>This also teaches Woney how to classify matching transactions in your household.</Text>
      {!suggestion && !item.category_name && suggestedCategory(item) !== "Uncategorized" &&
        <Text style={ui.caption}>Suggested category · {suggestedCategory(item)}</Text>}
      <Action secondary label="Suggest category" busy={action.pending === "suggest"}
        disabled={action.busy || uncertain || !categories.data} onPress={suggest} />
      <Notice message={suggestion} info />
      <Field label="New category" placeholder="e.g. Team lunches" value={name} maxLength={60}
        editable={!action.busy && !uncertain} onChangeText={setName} onSubmitEditing={add} />
      <Link label="Create category" disabled={!name.trim() || action.busy || uncertain} onPress={add} />
      {!!created && <Text style={ui.caption}>Created {created}. Save to apply a category.</Text>}
      <Notice message={categories.error} retry={categories.refresh} />
      {categories.busy && <Text style={ui.detail}>Loading categories…</Text>}
      <View style={ui.row}>
        {categories.data?.map((c) => <Choice key={c.id} selected={category === c.id} label={c.name}
            disabled={action.busy || uncertain} onPress={() => { setCategory(c.id); setSuggestion(""); action.setError(""); }} />)}
      </View>
      <Notice message={action.error} />
      <Action label="Save category" disabled={uncertain || !category || !categories.data || (category === item.category_id && !item.needs_review)}
        busy={action.busy} onPress={save} />
      <Link label={uncertain ? "Close" : "Cancel"} onPress={onCancel} disabled={action.busy} />
    </View>
  );
}
