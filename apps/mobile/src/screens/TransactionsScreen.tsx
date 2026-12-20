import { useCallback, useState } from "react";
import { Keyboard, Pressable, Text, View } from "react-native";
import type { TransactionResponse } from "@woney/api-client";
import { api } from "../api";
import { Action, Choice, Field, Link, Notice, Page, TransactionLine, ui } from "../components/Ledger";
import { colors, money } from "../theme";
import { dayLabel } from "../mobile";
import { failure, outcomeUnknown, useAction, useData } from "./data";
import { CashFlowReport } from "./CashFlowReport";

const pageSize = 25;

type Props = {
  householdId: string;
  onChanged: () => void;
  onConnect: () => void;
  cashFlow: boolean;
  onCashFlow: (enabled: boolean) => void;
};

export function TransactionsScreen({ householdId, onChanged, onConnect, cashFlow, onCashFlow }: Props) {
  const [review, setReview] = useState(false);
  const [query, setQuery] = useState("");
  const [draft, setDraft] = useState("");
  const [offset, setOffset] = useState(0);
  const [selected, setSelected] = useState("");
  const [feedback, setFeedback] = useState("");
  const update = useAction();
  const scope = JSON.stringify([householdId, query, review, offset]);
  const list = useData(useCallback(() => api.listTransactions(householdId, {
    limit: pageSize, offset, needsReview: review || undefined, q: query || undefined,
  }), [householdId, review, query, offset]), scope);

  function filter(text: string, needsReview: boolean, start = 0) {
    if (update.busy) return;
    Keyboard.dismiss();
    setSelected("");
    setFeedback("");
    setQuery(text.trim());
    setDraft(text.trim());
    setReview(needsReview);
    setOffset(start);
  }

  const switcher = (
    <View style={ui.row}>
      <Choice label="Transactions" selected={!cashFlow} disabled={update.busy} onPress={() => onCashFlow(false)} />
      <Choice label="Cash flow" selected={cashFlow} disabled={update.busy} onPress={() => onCashFlow(true)} />
    </View>
  );
  if (cashFlow) return (
    <Page key="cashFlow" title="Activity">
      {switcher}
      <CashFlowReport householdId={householdId} />
    </Page>
  );

  return (
    <Page key="transactions" title="Activity">
      {switcher}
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
      <Notice message={feedback} info />
      <Notice message={list.error} retry={list.refresh} />
      {list.busy && <Text accessibilityLiveRegion="polite" style={ui.detail}>Loading transactions…</Text>}
      {list.data && !list.data.items.length && (
        <View style={ui.form}>
          <Text style={ui.title}>{query || review || offset ? "No matching transactions" : "No transactions yet"}</Text>
          {query || review || offset ?
            <Action label="Clear filters" secondary onPress={() => filter("", false)} /> :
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
      <Notice message={categories.error} retry={categories.refresh} />
      {categories.busy && <Text style={ui.detail}>Loading categories…</Text>}
      <View style={ui.row}>
        {categories.data?.map((c) => <Choice key={c.id} selected={category === c.id} label={c.name}
          disabled={action.busy || uncertain} onPress={() => { setCategory(c.id); action.setError(""); }} />)}
      </View>
      <Notice message={action.error} />
      <Action label="Save category" disabled={uncertain || !category || !categories.data || (category === item.category_id && !item.needs_review)}
        busy={action.busy} onPress={save} />
      <Link label={uncertain ? "Close" : "Cancel"} onPress={onCancel} disabled={action.busy} />
    </View>
  );
}
