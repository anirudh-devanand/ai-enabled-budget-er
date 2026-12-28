import { useCallback, useRef, useState } from "react";
import { Keyboard, Pressable, ScrollView, Text, TextInput, View } from "react-native";
import { chatError, aiProviderName, assistantReportPrompt, defaultView, matchesLabel, splitReply, type ConversationResponse, type TransactionResponse, type ViewSpec } from "@woney/api-client";
import { api } from "../api";
import { Action, Field, Icon, Link, Notice, Page, ui } from "../components/Ledger";
import { ViewControls } from "../components/ViewControls";
import { cashReportRows } from "../mobile";
import { colors } from "../theme";
import { failure, outcomeUnknown, useAction, useData } from "./data";
import { useChatSettings, useSuggestionMode } from "./AccountScreen";
import { DocumentScreen } from "./DocumentScreen";
import { Analysis, currenciesFor, labelsFor } from "./InsightsScreen";

const examples = ["Where did I spend the most?", "Uber Eats vs other restaurants", "What are my balances?"];

export function AssistantScreen({ householdId, onAccount }: { householdId: string; onAccount: () => void }) {
  const [active, select] = useState<ConversationResponse>();
  const [mode, setMode] = useState<"chat" | "history" | "file">("chat");
  const [report, setReport] = useState<{ rows: TransactionResponse[]; view: ViewSpec }>();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [revision, setRevision] = useState(0);
  const [check, setCheck] = useState(false);
  const [manage, setManage] = useState<ConversationResponse>();
  const [title, setTitle] = useState("");
  const action = useAction();
  const modeSettings = useSuggestionMode();
  const chatSettings = useChatSettings();
  const history = useData(useCallback(() => api.listConversations(householdId), [householdId]));
  const id = active?.id;
  const messages = useData(useCallback(async () => id ? api.listChat(id) : [], [id, revision]), id ?? "");
  const visible = messages.data?.filter((m) => m.role === "user" || m.role === "assistant") ?? [];
  const scroll = useRef<ScrollView>(null);
  const input = useRef<TextInput>(null);
  const initial = defaultView("", 0);
  const [filter, setFilter] = useState(initial);
  const matching = history.data?.filter((c) => matchesLabel(c.title, filter.query) &&
    (!filter.exclude || !matchesLabel(c.title, filter.exclude)));
  const message = drafts[id ?? "new"] ?? "";
  function draft(text: string) {
    setDrafts((prev) => ({ ...prev, [id ?? "new"]: text }));
    if (!check) action.setError("");
  }
  function open(conversation?: ConversationResponse) {
    select(conversation);
    setManage(undefined);
    setMode("chat");
    action.setError("");
    setCheck(false);
  }
  function send() {
    const text = message.trim();
    if (action.busy || messages.busy || check || !text) return;
    Keyboard.dismiss();
    const prompt = assistantReportPrompt(text);
    if (prompt) {
      void action.run("report", async () => {
        const rows = await cashReportRows(api, householdId);
        try {
          const view = await api.promptView(prompt, defaultView("CAD"), labelsFor(rows), !!modeSettings && !modeSettings.generated_chat);
          if (!currenciesFor(rows).includes(view.currency)) {
            action.setError("No activity in that currency. Try another currency.");
            return;
          }
          setReport({ rows, view });
          draft("");
        } catch (error) {
          action.setError(error instanceof Error && error.message.includes("dates only")
            ? "Bank records only have dates. Try a date range or weekends."
            : "Check the date and amount ranges, then try again.");
        }
      }, (error) => failure(error, "Couldn’t load your activity. Try again."));
      return;
    }
    if (!chatSettings) {
      action.setError("Can’t confirm your AI settings yet. Check Account or try a local report.");
      return;
    }
    if (chatSettings.generated_chat && !modeSettings) {
      action.setError(chatSettings.available ? "Turn on AI assistance in Account to get a generated reply." : "AI chat is unavailable. Try a chart or a report.");
      return;
    }
    void action.run("send", async () => {
      const current = active ?? await api.createConversation(householdId);
      if (!active) {
        select(current);
        setDrafts((prev) => ({ ...prev, new: "", [current.id]: text }));
      }
      await api.sendChat(current.id, text);
      setDrafts((prev) => ({ ...prev, [current.id]: "" }));
      setRevision((n) => n + 1);
      void history.refresh();
    }, (e) => {
      const detail = chatError(e);
      if (detail) return detail;
      setCheck(outcomeUnknown(e));
      setRevision((n) => n + 1);
      void history.refresh();
      return failure(e, "Woney couldn’t answer this question. Your draft is still here.", true);
    });
  }
  function edit(remove: boolean) {
    if (!manage || action.busy || (!remove && !title.trim())) return;
    void action.run(remove ? "delete" : "rename", async () => {
      if (remove) {
        await api.deleteConversation(manage.id);
        if (id === manage.id) select(undefined);
        setDrafts((prev) => { const next = { ...prev }; delete next[manage.id]; return next; });
      } else {
        const updated = await api.renameConversation(manage.id, title.trim());
        if (id === updated.id) select(updated);
      }
      setManage(undefined);
      await history.refresh();
    }, (e) => {
      void history.refresh();
      setManage(undefined);
      return failure(e, "This chat couldn’t be updated.", true);
    });
  }

  if (mode === "file") return <DocumentScreen readOnly householdId={householdId} onClose={() => setMode("chat")} />;

  if (report) return (
    <Page title="Spending & income">
      <View style={ui.between}>
        <Link label="Back to chat" onPress={() => setReport(undefined)} />
        <Text style={ui.caption}>This report isn’t saved.</Text>
      </View>
      <Analysis rows={report.rows} seed={report.view} />
      <Text style={ui.caption}>Includes transfers and excludes investments. Each currency is shown separately.</Text>
    </Page>
  );

  if (mode === "history") return (
    <Page title="Chat history">
      <View style={ui.between}>
        <Link label="Back to chat" disabled={action.busy} onPress={() => { setManage(undefined); setMode("chat"); }} />
        <Link label="New chat" disabled={action.busy} onPress={() => open()} />
      </View>
      <ViewControls value={filter} reset={initial} scope="history" labels={history.data?.map((c) => c.title)}
        onChange={setFilter} disabled={action.busy} />
      <Notice message={history.error} retry={history.refresh} />
      <Notice message={action.error} />
      {history.busy && <Text style={ui.detail}>Loading chats…</Text>}
      {!matching?.length && history.data && <Text style={ui.detail}>{history.data.length ? "No matching chats." : "Your conversations will appear here."}</Text>}
      {!!matching?.length && <View style={ui.paper}>
        {matching.map((item) => (
          <View key={item.id} style={ui.entry}>
            <View style={ui.row}>
              <Pressable accessibilityRole="button" disabled={action.busy} style={[ui.grow, { minHeight: 44, justifyContent: "center" }]}
                onPress={() => open(item)}>
                <Text style={ui.title}>{item.title || "Untitled chat"}</Text>
                {item.updated_at && <Text style={ui.caption}>{new Date(item.updated_at).toLocaleDateString("en-CA")}</Text>}
              </Pressable>
              <Link label={manage?.id === item.id ? "Cancel" : "Manage"} disabled={action.busy} onPress={() => {
                setManage(manage?.id === item.id ? undefined : item); setTitle(item.title); action.setError("");
              }} />
            </View>
            {manage?.id === item.id && <>
              <Field label="Conversation title" editable={!action.busy} maxLength={80} value={title} onChangeText={setTitle} />
              <Action label="Save title" disabled={action.busy || !title.trim()} busy={action.pending === "rename"} onPress={() => edit(false)} />
              <DeleteChat onDelete={() => edit(true)} busy={action.busy} />
            </>}
          </View>
        ))}
      </View>}
    </Page>
  );

  return (
    <View style={ui.grow}>
      <View style={[ui.between, { paddingHorizontal: 19 }]}>
        <Link label="History" onPress={() => { setMode("history"); void history.refresh(); }} disabled={action.busy} />
        <Link label="New chat" onPress={() => open()} disabled={action.busy} />
      </View>
      <ScrollView ref={scroll} contentContainerStyle={ui.sheet} keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled" onContentSizeChange={() => {
          if (visible.length || action.busy) scroll.current?.scrollToEnd({ animated: false });
        }}>
        <Text style={active ? ui.heading : ui.mast} accessibilityRole="header">
          {history.data?.find((c) => c.id === id)?.title || active?.title || "Ask Woney"}
        </Text>
        <Notice message={messages.error} retry={messages.refresh} />
        {messages.busy && <Text style={ui.detail}>Loading messages…</Text>}
        {!active && !action.busy && <>
          <Text style={ui.body}>Explore your spending and balances. Keep passwords and account numbers out of your chat history.</Text>
          {examples.map((prompt) => <Action key={prompt} label={prompt} secondary onPress={() => {
            draft(prompt); input.current?.focus();
          }} />)}
          <Action secondary label="Explore a PDF or CSV" onPress={() => setMode("file")} />
          <Link label={modeSettings ? aiProviderName(modeSettings) + " · Privacy settings" : chatSettings?.generated_chat ? "AI settings" : "Local tools · Privacy settings"} onPress={onAccount} />
        </>}
        {visible.map((item) => {
          const { answer, tip, label } = splitReply(item);
          return (
            <View key={item.id} style={item.role === "user" ?
              [ui.form, { marginLeft: 35, backgroundColor: colors.accentSoft, gap: 5 }] : { gap: 5, marginRight: 10 }}>
              <Text style={ui.title}>{item.role === "user" ? "You" : "Woney"}</Text>
              <Text style={ui.body} selectable>{answer}</Text>
              {!!tip && <>
                <Text style={ui.caption}>{label}</Text>
                <Text style={ui.body} selectable>{tip}</Text>
              </>}
            </View>
          );
        })}
        {action.busy && <Text accessibilityLiveRegion="polite" style={ui.detail}>
          {action.pending === "report" ? "Building your report…" : "Getting your answer…"}
        </Text>}
        <Notice message={action.error} />
        {check && <Link label="I’ve checked chat history" disabled={messages.busy}
          onPress={() => { setCheck(false); action.setError(""); }} />}
      </ScrollView>
      <View style={[ui.row, { paddingHorizontal: 11, paddingVertical: 10, columnGap: 6, backgroundColor: colors.card }]}>
        <Pressable accessibilityRole="button" accessibilityLabel="Explore a document" onPress={() => setMode("file")}
          style={ui.touch} disabled={action.busy}><Icon name="attach" /></Pressable>
        <TextInput ref={input} style={[ui.field, ui.grow, { maxHeight: 120 }]} value={message} onChangeText={draft}
          multiline maxLength={4000} accessibilityLabel="Question for Woney" placeholder="Ask Woney"
          placeholderTextColor={colors.muted} editable={!action.busy} />
        <Action label="Send" onPress={send} busy={action.busy} disabled={!message.trim() || check || messages.busy} />
      </View>
    </View>
  );
}

function DeleteChat({ onDelete, busy }: { onDelete: () => void; busy: boolean }) {
  const [confirm, setConfirm] = useState(false);
  if (!confirm) return <Link label="Delete chat" onPress={() => setConfirm(true)} disabled={busy} />;
  return (
    <>
      <Text style={ui.detail}>Deleting this conversation removes all of its messages. You can’t undo this.</Text>
      <Action label="Delete permanently" secondary disabled={busy} onPress={onDelete} />
      <Link label="Keep chat" disabled={busy} onPress={() => setConfirm(false)} />
    </>
  );
}
