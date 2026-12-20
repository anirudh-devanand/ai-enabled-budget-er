import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Pressable, Text, View } from "react-native";
import { api } from "../api";
import { Action, Icon, Notice, Page, ui } from "../components/Ledger";
import { connectUrl, syncedAt, type ConnectTab } from "../mobile";
import { colors } from "../theme";
import { useAction, useData } from "./data";

const options: { id: ConnectTab; name: string; detail: string }[] = [
  { id: "plaid", name: "Link a bank", detail: "Connect a supported Canadian bank with Plaid." },
  { id: "brokerages", name: "Link a brokerage", detail: "Import holdings from Wealthsimple or Interactive Brokers with SnapTrade." },
  { id: "csv", name: "Import a statement", detail: "Upload a CSV file for an account you manage manually." },
];

export function ConnectScreen({ householdId, onReturn, onHome }: {
  householdId: string; onReturn: () => void; onHome: () => void;
}) {
  const opening = useAction();
  const resource = useData(useCallback(() => api.listConnections(householdId), [householdId]));
  const pending = useRef(false);
  const [returned, setReturned] = useState(false);

  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active" || !pending.current) return;
      pending.current = false;
      setReturned(true);
      onReturn();
    });
    return () => subscription.remove();
  }, [onReturn]);

  function connect(tab: ConnectTab) {
    void opening.run(tab, async () => {
      setReturned(false);
      const url = connectUrl(tab, process.env.EXPO_PUBLIC_WEB_URL);
      pending.current = true;
      await Linking.openURL(url);
    }, () => {
      pending.current = false;
      return "Your browser couldn’t open. Try again or open Connect on the Woney website.";
    });
  }

  return (
    <Page title="Connect" subtitle="Finish in your browser using the same Woney account. Return here to check your connections.">
      <View style={ui.paper}>
        {options.map(({ id, name, detail }, index) => (
          <Pressable key={id} accessibilityRole="link" accessibilityHint="Opens Woney in your browser"
            accessibilityState={{ busy: opening.pending === id, disabled: opening.busy }}
            disabled={opening.busy} onPress={() => connect(id)}
            style={({ pressed }) => [ui.row, ui.entry, !index && { borderTopWidth: 0 }, pressed && { opacity: 0.6 }]}>
            <View style={[ui.grow, { gap: 3 }]}>
              <Text style={ui.link}>{opening.pending === id ? "Opening…" : name}</Text>
              <Text style={ui.detail}>{detail}</Text>
            </View>
            <Icon name="external" color={colors.accent} />
          </Pressable>
        ))}
      </View>
      <Notice message={opening.error} />
      <Text accessibilityRole="header" style={ui.heading}>Your connections</Text>
      <Notice message={resource.error} retry={resource.refresh} />
      {resource.data?.map((connection) => (
        <View key={connection.id} style={ui.entry}>
          <Text style={ui.title}>{connection.institution_name || connection.provider}</Text>
          <Text style={ui.detail}>{connection.status === "error" ? "Sync failed. Open your account on the website to reconnect."
            : connection.status === "pending" ? "Sync pending" : syncedAt(connection.last_synced_at)}</Text>
        </View>
      ))}
      {resource.data?.length === 0 && <Text style={ui.detail}>No connections yet. Choose a method above to get started.</Text>}
      {returned && <Action label="View accounts" onPress={onHome} />}
      <Action label="Check connections" secondary busy={resource.busy} onPress={onReturn} />
    </Page>
  );
}
