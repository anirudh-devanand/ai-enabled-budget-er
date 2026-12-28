import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { Switch, Text, View } from "react-native";
import { aiDisclosure, type UserResponse } from "@woney/api-client";
import { api } from "../api";
import { VerificationSetup } from "./VerificationSetup";
import { Action, Link, Notice, Page, ui } from "../components/Ledger";
import { colors } from "../theme";
import { allowCloudAI } from "../mobile";
import { failure, useAction, useData } from "./data";

function usePreferenceState() {
  const preference = useData(useCallback(() => api.getAISettings(), []));
  const change = useAction();
  const [confirmed, setConfirmed] = useState<Awaited<ReturnType<typeof api.getAISettings>>>();
  const current = confirmed ?? preference.data;
  const error = change.error || preference.error;
  const busy = preference.busy || change.busy;
  function update(next: boolean) {
    if (busy || error) return;
    void change.run("save", async () => setConfirmed(await api.setAIEnabled(next, current?.provider, current?.generated_chat)), (e) =>
      failure(e, "The preference couldn’t be saved. Check your settings again.", true));
  }
  function refresh() {
    change.setError("");
    setConfirmed(undefined);
    void preference.refresh();
  }
  return { current, update, busy, error, refresh };
}

const Preference = createContext<ReturnType<typeof usePreferenceState> | null>(null);

export function PreferenceProvider({ children }: { children: ReactNode }) {
  const value = usePreferenceState();
  return <Preference.Provider value={value}>{children}</Preference.Provider>;
}

export function useChatSettings() {
  return useContext(Preference)?.current;
}

export function useSuggestionMode() {
  const value = useContext(Preference);
  return allowCloudAI(value?.current, value?.busy, value?.error) ? value?.current : undefined;
}

export function AccountScreen({ user, onChanged, onLogout, onConnect, onUpload }: {
  user: UserResponse; onChanged: (user: UserResponse) => void; onLogout: () => void; onConnect?: () => void; onUpload?: () => void;
}) {
  const { current, update, busy, error, refresh } = useContext(Preference)!;
  return (
    <Page title="Account">
      <View style={ui.form}>
        <Text style={ui.heading}>{user.display_name}</Text>
        <Text style={ui.detail}>{user.email}</Text>
      </View>
      <VerificationSetup user={user} onChanged={onChanged} />
      <Text style={ui.heading} accessibilityRole="header">Privacy</Text>
      <View style={ui.form}>
        <View style={ui.between}>
          <Text style={ui.title}>AI assistance</Text>
          <Switch accessibilityLabel="AI assistance" value={current?.enabled ?? false}
            disabled={busy || !!error || !current || (!current.available && !current.enabled)}
            trackColor={{ true: colors.positive }} onValueChange={update} />
        </View>
        {current && <Text style={ui.detail}>{aiDisclosure(current)}</Text>}
        <Text style={ui.detail}>Woney calculates your totals. Charts and filters work with AI off.</Text>
        <Notice message={error} retry={refresh} />
        {!error && <Text style={ui.caption} accessibilityLiveRegion="polite">
          {busy ? "Checking settings…" : current?.enabled ? "AI assistance is on." : "AI assistance is off."}
        </Text>}
      </View>
      {onConnect && <Action secondary label="Manage connections" onPress={onConnect} />}
      {onUpload && <Action secondary label="Statements" onPress={onUpload} />}
      <Link label="Sign out" onPress={onLogout} />
    </Page>
  );
}
