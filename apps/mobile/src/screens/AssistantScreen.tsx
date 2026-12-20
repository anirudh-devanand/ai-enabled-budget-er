import { useRef, useState } from "react";
import { Keyboard, ScrollView, Text, TextInput, View } from "react-native";
import { api } from "../api";
import { Action, Notice, ui } from "../components/Ledger";
import { colors } from "../theme";
import { failure, useAction } from "./data";

const examples = ["Where did I spend the most?", "How much did I spend on groceries?", "What are my balances?"];

export function AssistantScreen({ householdId }: { householdId: string }) {
  const conversationId = useRef<string | undefined>(undefined);
  const [message, setMessage] = useState("");
  const [replies, setReplies] = useState<{ question: string; answer: string }[]>([]);
  const action = useAction();
  const scroll = useRef<ScrollView>(null);
  const input = useRef<TextInput>(null);

  function send() {
    const text = message.trim();
    if (action.busy || !text) return;
    Keyboard.dismiss();
    void action.run("send", async () => {
      if (!conversationId.current) conversationId.current = (await api.createConversation(householdId)).id;
      const answer = await api.sendChat(conversationId.current, text);
      setReplies((all) => [...all, { question: text, answer: answer.content }]);
      setMessage("");
    }, (e) => failure(e, "Woney couldn’t answer this question. Your draft is still here.", true));
  }

  return (
    <View style={ui.grow}>
      <ScrollView ref={scroll} contentContainerStyle={ui.sheet} keyboardDismissMode="on-drag"
        keyboardShouldPersistTaps="handled" onContentSizeChange={() => {
          if (replies.length || action.busy) scroll.current?.scrollToEnd({ animated: false });
        }}>
        <Text style={ui.mast} accessibilityRole="header">Ask Woney</Text>
        {!replies.length && !action.busy && (
          <>
            <Text style={ui.body}>Explore spending and balances in this household. Check the figures against your statements.</Text>
            <Text style={ui.detail}>Keep passwords, card numbers and personal details out of chat.</Text>
            {examples.map((prompt) => (
              <Action key={prompt} label={prompt} secondary onPress={() => {
                setMessage(prompt);
                input.current?.focus();
              }} />
            ))}
          </>
        )}
        {replies.map(({ question, answer }, i) => (
          <View style={{ gap: 10 }} key={i}>
            <View style={[ui.form, { marginLeft: 30, backgroundColor: colors.accentSoft }]}>
              <Text style={ui.title}>You</Text>
              <Text style={ui.body}>{question}</Text>
            </View>
            <View style={[ui.form, { marginRight: 16 }]}>
              <Text style={ui.title}>Woney</Text>
              <Text style={ui.body} selectable accessibilityLiveRegion="polite">{answer}</Text>
            </View>
          </View>
        ))}
        {action.busy && <Text accessibilityLiveRegion="polite" style={ui.detail}>Getting your answer…</Text>}
        <Notice message={action.error} />
      </ScrollView>
      <View style={[ui.row, { paddingHorizontal: 15, paddingVertical: 12, backgroundColor: colors.card }]}>
        <TextInput ref={input} style={[ui.field, ui.grow, { maxHeight: 120 }]} value={message}
          onChangeText={(text) => { setMessage(text); action.setError(""); }} multiline maxLength={4000}
          accessibilityLabel="Question for Woney" placeholder="Ask a question" placeholderTextColor={colors.muted}
          editable={!action.busy} />
        <Action label="Send" onPress={send} busy={action.busy} disabled={!message.trim()} />
      </View>
    </View>
  );
}
