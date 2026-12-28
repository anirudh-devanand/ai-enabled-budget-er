import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, BackHandler, Keyboard, KeyboardAvoidingView, Platform, Pressable,
  Text, View, useWindowDimensions,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import type { UserResponse, ViewSpec } from "@woney/api-client";
import { api } from "./src/api";
import { Icon, Link, Notice, ui, WarmHeader, Wordmark } from "./src/components/Ledger";
import { colors } from "./src/theme";
import { AuthScreen } from "./src/screens/AuthScreen";
import { AssistantScreen } from "./src/screens/AssistantScreen";
import { AccountScreen, PreferenceProvider } from "./src/screens/AccountScreen";
import { InsightsScreen } from "./src/screens/InsightsScreen";
import { DocumentScreen } from "./src/screens/DocumentScreen";
import { ConnectScreen } from "./src/screens/ConnectScreen";
import { PlanScreen } from "./src/screens/PlanScreen";
import { HomeScreen } from "./src/screens/HomeScreen";
import { TransactionsScreen } from "./src/screens/TransactionsScreen";
import { failure, Revision, useAction, useData } from "./src/screens/data";

const tabs = [
  { id: "home", label: "Home" }, { id: "txns", label: "Activity" }, { id: "insights", label: "Insights" },
  { id: "plan", label: "Plan" }, { id: "assistant", label: "Ask" },
] as const;
type Tab = (typeof tabs)[number]["id"];
type Screen = Tab | "account" | "connect" | "upload";

export default function App() {
  const [user, setUser] = useState<UserResponse | null>(null);
  return (
    <SafeAreaProvider>
      <StatusBar style={user ? "dark" : "light"} />
      <SafeAreaView edges={["top"]} style={{ flex: 1, backgroundColor: user ? colors.sand : colors.text }}>
        <SafeAreaView edges={["bottom", "left", "right"]} style={{ flex: 1, backgroundColor: colors.card }}>
          <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={ui.grow}>
            {user ? <PreferenceProvider key={user.id}><SignedIn user={user} onChanged={next => setUser(current => current?.id === next.id ? next : current)} onSignOut={() => setUser(null)} /></PreferenceProvider> :
              <AuthScreen onSignedIn={setUser} />}
          </KeyboardAvoidingView>
        </SafeAreaView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function SignedIn({ user, onChanged, onSignOut }: {
  user: UserResponse; onChanged: (next: UserResponse) => void; onSignOut: () => void;
}) {
  const [tab, setTab] = useState<Screen>("home");
  const [planTab, setPlanTab] = useState<"budget" | "goals">("budget");
  const [insights, setInsights] = useState<{ id: number; view?: ViewSpec }>({ id: 0 });
  const [visited, setVisited] = useState<Screen[]>(["home"]);
  const trail = useRef<Screen[]>([]);
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState("");
  const [reauth, setReauth] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const { width, fontScale } = useWindowDimensions();
  const sync = useAction();
  const households = useData(useCallback(() => api.listHouseholds(), []));
  const household = households.data?.[0];
  const invalidate = useCallback(() => setRevision((n) => n + 1), []);

  function open(next: Screen) {
    if (tab === next) return;
    Keyboard.dismiss();
    if (trail.current.includes(next)) trail.current = trail.current.slice(0, trail.current.indexOf(next));
    else if (next === "account" || next === "connect" || next === "upload") trail.current.push(tab);
    else trail.current = [];
    if (next !== "account") setVisited((all) => all.includes(next) ? all : [...all, next]);
    setTab(next);
  }

  function back() {
    Keyboard.dismiss();
    setTab(trail.current.pop() ?? "home");
  }

  useEffect(() => {
    if (Platform.OS !== "android" || tab === "home") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      back();
      return true;
    });
    return () => sub.remove();
  }, [tab]);

  async function logout() {
    setSigningOut(true);
    try {
      await api.logout();
    } finally {
      onSignOut();
    }
  }

  function refreshBanks(automatic = false) {
    setMessage("");
    setReauth(false);
    void sync.run("refresh", async () => {
      if (!user.mfa_enabled) {
        invalidate();
        setMessage("Enable two-step verification on the website to sync your banks.");
        return;
      }
      const result = await api.syncMineBanks();
      invalidate();
      if (result.reauth_required?.length) {
        setReauth(true);
        setMessage("A bank needs you to sign in again. Some balances may be out of date.");
      } else if (result.failed) {
        setMessage(`${result.failed} connection${result.failed === 1 ? "" : "s"} couldn’t update. Earlier balances shown.`);
      } else if (!automatic) {
        setMessage(result.synced ? "Sync complete." : "No connections to sync.");
      }
    }, (err) => failure(err, "Couldn’t update your accounts. Earlier balances shown.", true));
  }

  const started = useRef(false);
  useEffect(() => {
    if (started.current || !user.mfa_enabled) return;
    started.current = true;
    refreshBanks(true);
  }, [user.mfa_enabled]);

  if (signingOut) return <View style={[ui.grow, ui.touch]}>
    <ActivityIndicator color={colors.accent} /><Text style={ui.detail}>Signing out…</Text>
  </View>;

  const stackedTabs = width / fontScale < 310;
  return (
    <View style={[ui.grow, { backgroundColor: colors.bg }]}>
      <WarmHeader />
      <View style={[ui.between, { paddingHorizontal: 19, paddingVertical: 5 }]}>
        {trail.current.length ? <Link label="Back" onPress={back} /> : <Wordmark />}
        <View style={ui.row}>
          <Pressable accessibilityRole="button" accessibilityLabel="Refresh bank connections"
            accessibilityState={{ busy: sync.busy }} onPress={() => refreshBanks()} style={ui.touch} disabled={sync.busy}>
            {sync.busy ? <ActivityIndicator color={colors.accent} /> : <Icon name="sync" />}
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel="Account and settings" style={ui.touch}
            onPress={() => tab === "account" ? back() : open("account")}>
            <Icon name="account" active={tab === "account"} />
          </Pressable>
        </View>
      </View>
      {(sync.error || message) && (
        <View style={{ paddingHorizontal: 19 }}>
          <Notice info={!sync.error} message={sync.error || message} />
          <View style={ui.between}>
            {reauth && <Link label="Review connections" onPress={() => open("connect")} />}
            <Link label="Dismiss" onPress={() => { sync.setError(""); setMessage(""); }} />
          </View>
        </View>
      )}
      {!household && tab !== "account" && <View style={{ margin: 19 }}>
        {households.busy ? <ActivityIndicator accessibilityLabel="Loading household" color={colors.accent} /> :
          <Notice message={households.error ?? "No household found for this account."} retry={households.refresh} />}
      </View>}
      <Revision.Provider value={revision}>
        {tab === "account" && <AccountScreen user={user} onChanged={onChanged} onLogout={logout}
          onConnect={household ? () => open("connect") : undefined}
          onUpload={household ? () => open("upload") : undefined} />}
        {household && visited.map((id) => (
          <View key={`${household.id}/${id}`} style={[ui.grow, tab !== id && { display: "none" }]}
            accessibilityElementsHidden={id !== tab} importantForAccessibility={id === tab ? "auto" : "no-hide-descendants"}>
            {id === "home" && <HomeScreen household={household} onOpenConnect={() => open("connect")}
              onOpenGoals={() => { setPlanTab("goals"); open("plan"); }}
              onOpenActivity={() => open("txns")} onOpenCashFlow={() => {
                setInsights(({ id }) => ({ id: id + 1 })); open("insights");
              }} />}
            {id === "txns" && <TransactionsScreen householdId={household.id} onChanged={invalidate}
              onInsights={(view) => { setInsights(({ id }) => ({ id: id + 1, view })); open("insights"); }}
              onUpload={() => open("upload")}
              onConnect={() => open("connect")} />}
            {id === "insights" && <InsightsScreen householdId={household.id} seed={insights.view} serial={insights.id} />}
            {id === "plan" && <PlanScreen householdId={household.id} onChanged={invalidate}
              section={planTab} onSection={setPlanTab} />}
            {id === "assistant" && <AssistantScreen householdId={household.id} onAccount={() => open("account")} />}
            {id === "upload" && <DocumentScreen householdId={household.id} onImported={invalidate}
              onClose={back} onActivity={() => open("txns")} />}
            {id === "connect" && <ConnectScreen householdId={household.id} onReturn={invalidate}
              onUpload={() => open("upload")}
              onHome={() => open("home")} />}
          </View>
        ))}
      </Revision.Provider>
      {household && <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap", backgroundColor: colors.card,
        borderTopWidth: 0.5, borderTopColor: colors.border, paddingVertical: 4 }}>
        {tabs.map(({ id, label }) => {
          const active = tab === id;
          const color = active ? colors.accent : colors.muted;
          return (
            <Pressable key={id} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected: active }}
              style={({ pressed }) => [ui.touch, { flexGrow: 1, flexBasis: stackedTabs ? "33%" : "20%", gap: 4,
                paddingVertical: 7, backgroundColor: pressed ? colors.accentSoft : colors.card }]}
              onPress={() => open(id)}>
              <Icon name={id} color={color} active={active} />
              <Text style={{ color, fontWeight: active ? "700" : "400", fontSize: 11 }}>{label}</Text>
            </Pressable>
          );
        })}
      </View>}
    </View>
  );
}
