import { useCallback, useEffect, useRef, useState } from "react";
import {
  ActivityIndicator, BackHandler, Keyboard, KeyboardAvoidingView, Platform, Pressable,
  Text, View, useWindowDimensions,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import { StatusBar } from "expo-status-bar";
import type { UserResponse } from "@woney/api-client";
import { api } from "./src/api";
import { Icon, Link, Notice, ui, WarmHeader, Wordmark } from "./src/components/Ledger";
import { colors } from "./src/theme";
import { AuthScreen } from "./src/screens/AuthScreen";
import { AssistantScreen } from "./src/screens/AssistantScreen";
import { BudgetsScreen } from "./src/screens/BudgetsScreen";
import { ConnectScreen } from "./src/screens/ConnectScreen";
import { GoalsScreen } from "./src/screens/GoalsScreen";
import { HomeScreen } from "./src/screens/HomeScreen";
import { TransactionsScreen } from "./src/screens/TransactionsScreen";
import { failure, Revision, useAction, useData } from "./src/screens/data";

const tabs = [
  { id: "home", label: "Home" }, { id: "txns", label: "Activity" }, { id: "budgets", label: "Budget" },
  { id: "goals", label: "Goals" }, { id: "assistant", label: "Ask" }, { id: "connect", label: "Connect" },
] as const;
type Tab = (typeof tabs)[number]["id"];

export default function App() {
  const [user, setUser] = useState<UserResponse | null>(null);
  return (
    <SafeAreaProvider>
      <StatusBar style={user ? "dark" : "light"} />
      <SafeAreaView edges={["top"]} style={{ flex: 1, backgroundColor: user ? colors.sand : colors.text }}>
        <SafeAreaView edges={["bottom", "left", "right"]} style={{ flex: 1, backgroundColor: colors.card }}>
          <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined} style={ui.grow}>
            {user ? <SignedIn key={user.id} user={user} onSignOut={() => setUser(null)} /> :
              <AuthScreen onSignedIn={setUser} />}
          </KeyboardAvoidingView>
        </SafeAreaView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

function SignedIn({ user, onSignOut }: { user: UserResponse; onSignOut: () => void }) {
  const [tab, setTab] = useState<Tab>("home");
  const [cashFlow, setCashFlow] = useState(false);
  const [visited, setVisited] = useState<Tab[]>(["home"]);
  const [revision, setRevision] = useState(0);
  const [message, setMessage] = useState("");
  const [reauth, setReauth] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const { width, fontScale } = useWindowDimensions();
  const sync = useAction();
  const households = useData(useCallback(() => api.listHouseholds(), []));
  const household = households.data?.[0];
  const invalidate = useCallback(() => setRevision((n) => n + 1), []);

  function open(next: Tab) {
    Keyboard.dismiss();
    setVisited((all) => all.includes(next) ? all : [...all, next]);
    setTab(next);
  }

  useEffect(() => {
    if (Platform.OS !== "android" || tab === "home") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      open("home");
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
        <Wordmark />
        <View style={ui.row}>
          <Pressable accessibilityRole="button" accessibilityLabel="Refresh bank connections"
            accessibilityState={{ busy: sync.busy }} onPress={() => refreshBanks()} style={ui.touch} disabled={sync.busy}>
            {sync.busy ? <ActivityIndicator color={colors.accent} /> : <Icon name="sync" />}
          </Pressable>
          <Link label="Sign out" onPress={logout} />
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
      {!household && <View style={{ margin: 19 }}>
        {households.busy ? <ActivityIndicator accessibilityLabel="Loading household" color={colors.accent} /> :
          <Notice message={households.error ?? "No household found for this account."} retry={households.refresh} />}
      </View>}
      <Revision.Provider value={revision}>
        {household && visited.map((id) => (
          <View key={`${household.id}/${id}`} style={[ui.grow, tab !== id && { display: "none" }]}
            accessibilityElementsHidden={id !== tab} importantForAccessibility={id === tab ? "auto" : "no-hide-descendants"}>
            {id === "home" && <HomeScreen household={household} onOpenConnect={() => open("connect")}
              onOpenGoals={() => open("goals")}
              onOpenActivity={() => { setCashFlow(false); open("txns"); }}
              onOpenCashFlow={() => { setCashFlow(true); open("txns"); }} />}
            {id === "txns" && <TransactionsScreen householdId={household.id} onChanged={invalidate}
              cashFlow={cashFlow} onCashFlow={setCashFlow}
              onConnect={() => open("connect")} />}
            {id === "budgets" && <BudgetsScreen householdId={household.id} />}
            {id === "goals" && <GoalsScreen householdId={household.id} onChanged={invalidate} />}
            {id === "assistant" && <AssistantScreen householdId={household.id} />}
            {id === "connect" && <ConnectScreen householdId={household.id} onReturn={invalidate}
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
              style={({ pressed }) => [ui.touch, { flexGrow: 1, flexBasis: stackedTabs ? "33%" : "16%", gap: 4,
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
