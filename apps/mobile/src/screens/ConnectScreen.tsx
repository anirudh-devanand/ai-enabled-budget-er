import { useCallback, useEffect, useRef, useState } from "react";
import { AppState, Linking, Pressable, Text, View } from "react-native";
import { defaultView, matchesLabel } from "@woney/api-client";
import { ViewControls } from "../components/ViewControls";
import { api } from "../api";
import { Action, Icon, Link, Notice, Page, ui } from "../components/Ledger";
import { bankSyncLabel, canManageBank, connectUrl, manageBanksUrl, type ConnectTab } from "../mobile";
import { colors } from "../theme";
import { failure, useAction, useData } from "./data";

const options: { id: ConnectTab; name: string; detail: string }[] = [
  { id: "plaid", name: "Link a bank", detail: "Connect a supported Canadian bank with Plaid." },
  { id: "flinks", name: "Link with Flinks", detail: "Choose Flinks for a supported Canadian institution." },
  { id: "brokerages", name: "Link a brokerage", detail: "Import holdings from Wealthsimple or Interactive Brokers with SnapTrade." },
];

export function ConnectScreen({ householdId, onReturn, onHome, onUpload }: {
  householdId: string; onReturn: () => void; onHome: () => void; onUpload: () => void;
}) {
  const opening = useAction();
  const status = useData(useCallback(() => api.getBankStatus(), []));
  const initial = defaultView("", 0);
  const [view, setView] = useState(initial);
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

  function connect(tab: ConnectTab | "manage") {
    void opening.run(tab, async () => {
      setReturned(false);
      const url = tab === "manage"
        ? manageBanksUrl(process.env.EXPO_PUBLIC_WEB_URL)
        : connectUrl(tab, process.env.EXPO_PUBLIC_WEB_URL);
      pending.current = true;
      await Linking.openURL(url);
    }, () => {
      pending.current = false;
      return "Your browser couldn’t open. Try again or open Connect on the Woney website.";
    });
  }

  const beta = status.data?.private_beta;
  const sampleOnly = status.data?.statements_enabled === false;
  const demo = resource.data?.some(c => c.provider === "demo" && c.status === "active");
  function addSample() {
    void opening.run("demo", async () => {
      await api.createConnection(householdId, "demo-seed:scotia:180");
      onReturn();
      onHome();
    }, e => failure(e, "Couldn’t load the sample bank. Check your activity and try again."));
  }

  return (
    <Page title={beta ? "Add activity" : "Connect"} subtitle={!status.data ? "Checking available methods…" : beta
      ? "Explore Woney with sample activity. Live bank connections are paused."
      : "Bank and brokerage links open in your browser. Use your Woney account and return here to check the connection."}>
      {beta && <View style={ui.form}>
        <Text style={ui.heading}>Sample bank</Text>
        <Text style={ui.detail}>Six months of Canadian pay deposits, bills and purchases across chequing, savings and a credit card.</Text>
        <Action label={demo ? "View sample accounts" : "Load demo data"} onPress={demo ? onHome : addSample}
          disabled={opening.busy || resource.busy} busy={opening.pending === "demo"} />
      </View>}
      {!!status.data && <Action label={sampleOnly ? "Sample statement" : "Upload documents"} onPress={onUpload} secondary={beta} />}
      <Notice message={status.error} retry={status.refresh} />
      {!beta && !!status.data && <View style={ui.paper}>
        {options.map(({ id, name, detail }, index) => {
          const mode = id === "plaid" ? status.data?.plaid_mode : id === "flinks" ? status.data?.flinks_mode : status.data?.snaptrade_mode;
          const disabled = opening.busy || !mode || mode === "disabled";
          return (
          <Pressable key={id} accessibilityRole="link" accessibilityHint="Opens Woney in your browser"
            accessibilityState={{ busy: opening.pending === id, disabled }}
            disabled={disabled} onPress={() => connect(id)}
            style={({ pressed }) => [ui.row, ui.entry, !index && { borderTopWidth: 0 }, pressed && { opacity: 0.6 }]}>
            <View style={[ui.grow, { gap: 3 }]}>
              <Text style={ui.link}>{opening.pending === id ? "Opening…" : name}</Text>
              <Text style={ui.detail}>{id === "flinks" && mode === "test"
                ? "Choose Flinks Capital for a simulated Canadian bank." : detail}</Text>
              <Text style={[ui.caption, mode !== "live" && { color: colors.warning }]}>
                {mode === "live" ? "Configured for live connections" : mode === "test" ? "Test accounts only" :
                  status.busy ? "Checking availability…" : "Currently unavailable"}
              </Text>
            </View>
            {!!mode && mode !== "disabled" && <Icon name="external" color={colors.accent} />}
          </Pressable>
        );})}
      </View>}
      <Notice message={opening.error} />
      <Text accessibilityRole="header" style={ui.heading}>Your connections</Text>
      {!!resource.data?.length && <ViewControls value={view} onChange={setView} reset={initial}
        scope="connections" labels={resource.data.flatMap((c) => [c.institution_name ?? "", c.provider])} />}
      <Notice message={resource.error} retry={resource.refresh} />
      {resource.data?.filter((c) => {
        const name = `${c.institution_name} ${c.provider}`;
        return matchesLabel(name, view.query) && (!view.exclude || !matchesLabel(name, view.exclude));
      }).map((connection) => (
        <View key={connection.id} style={ui.entry}>
          <Text style={ui.title}>{connection.institution_name || connection.provider}</Text>
          <Text style={ui.detail}>{bankSyncLabel(connection.status, connection.last_synced_at)}</Text>
        </View>
      ))}
      {resource.data?.length === 0 && <Text style={ui.detail}>No connections yet. Choose a method above to get started.</Text>}
      {!!status.data && !beta && resource.data?.some(canManageBank) && (
        <Link label={opening.pending === "manage" ? "Opening…" : "Manage linked banks"}
          hint="Opens Woney in your browser to sync, reconnect or disconnect a bank"
          disabled={opening.busy} onPress={() => connect("manage")} />
      )}
      {returned && <Action label="View accounts" onPress={onHome} />}
      <Action label="Check connections" secondary busy={resource.busy} onPress={onReturn} />
    </Page>
  );
}
