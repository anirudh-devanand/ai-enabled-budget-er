import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { Switch, Text, View } from "react-native";
import { aiDisclosure, type UserResponse } from "@woney/api-client";
import { api } from "../api";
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
    void change.run("save", async () => setConfirmed(await api.setAIEnabled(next, current?.provider)), (e) =>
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

export function useSuggestionMode() {
  const value = useContext(Preference);
  return allowCloudAI(value?.current, value?.busy, value?.error) ? value?.current : undefined;
}

export function AccountScreen({ user, onLogout, onConnect, onUpload }: {
  user: UserResponse; onLogout: () => void; onConnect?: () => void; onUpload?: () => void;
}) {
  const { current, update, busy, error, refresh } = useContext(Preference)!;
  return (
    <Page title="Account">
      <View style={ui.form}>
        <Text style={ui.heading}>{user.display_name}</Text>
        <Text style={ui.detail}>{user.email}</Text>
        <Text style={ui.detail}>Two-step verification is {user.mfa_enabled ? "on" : "off"}.</Text>
      </View>
      <Text style={ui.heading} accessibilityRole="header">Privacy</Text>
      <View style={ui.form}>
        <View style={ui.between}>
          <Text style={ui.title}>AI assistance</Text>
          <Switch accessibilityLabel="AI assistance" value={current?.enabled ?? false}
            disabled={busy || !!error || !current || (!current.available && !current.enabled)}
            trackColor={{ true: colors.positive }} onValueChange={update} />
        </View>
        {current && <Text style={ui.detail}>{aiDisclosure(current)}</Text>}
        <Text style={ui.detail}>Woney calculates your totals. Chat and filters still work with suggestions off.</Text>
        <Notice message={error} retry={refresh} />
        {!error && <Text style={ui.caption} accessibilityLiveRegion="polite">
          {busy ? "Checking settings…" : current?.enabled ? "Suggestions are on." : "Suggestions are off."}
        </Text>}
      </View>
      {onConnect && <Action secondary label="Manage connections" onPress={onConnect} />}
      {onUpload && <Action secondary label="Upload documents" onPress={onUpload} />}
      <Link label="Sign out" onPress={onLogout} />
    </Page>
  );
}
