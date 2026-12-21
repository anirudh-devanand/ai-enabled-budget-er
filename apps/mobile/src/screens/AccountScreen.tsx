import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { Switch, Text, View } from "react-native";
import type { UserResponse } from "@woney/api-client";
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
    void change.run("save", async () => setConfirmed(await api.setAIEnabled(next)), (e) =>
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

export function useCloudAI() {
  const value = useContext(Preference);
  return allowCloudAI(value?.current, value?.busy, value?.error);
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
          <Text style={ui.title}>Optional cloud AI</Text>
          <Switch accessibilityLabel="Optional cloud AI" value={current?.enabled ?? false}
            disabled={busy || !!error || !current || (!current.available && !current.enabled)}
            trackColor={{ true: colors.positive }} onValueChange={update} />
        </View>
        <Text style={ui.detail}>When on, Woney can share anonymous request types and broad patterns with an AI provider for chart and category suggestions. Your prompts, documents and transaction amounts stay out of those requests.</Text>
        <Text style={ui.detail}>When off, you can still chat with Woney, change views with local prompts and use all manual controls.</Text>
        <Notice message={error} retry={refresh} />
        {!error && <Text style={ui.caption} accessibilityLiveRegion="polite">
          {busy ? "Checking settings…" : !current?.available ? "Cloud AI is currently unavailable." :
            current.enabled ? "Cloud AI is on." : "Cloud AI is off."}
        </Text>}
      </View>
      {onConnect && <Action secondary label="Manage connections" onPress={onConnect} />}
      {onUpload && <Action secondary label="Upload documents" onPress={onUpload} />}
      <Link label="Sign out" onPress={onLogout} />
    </Page>
  );
}
