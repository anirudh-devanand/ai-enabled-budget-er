import { useState } from "react";
import { Keyboard, Text, View } from "react-native";
import { ApiError, type UserResponse } from "@woney/api-client";
import { api } from "../api";
import { Action, Field, Link, Notice, ui } from "../components/Ledger";
import { failure, outcomeUnknown, useAction } from "./data";

export function VerificationSetup({ user, onChanged, onContinue }: {
  user: UserResponse;
  onChanged: (user: UserResponse) => void;
  onContinue?: () => void;
}) {
  const [secret, setSecret] = useState("");
  const [input, setInput] = useState("");
  const [codes, setCodes] = useState<string[]>([]);
  const [replacing, setReplacing] = useState(false);
  const [check, setCheck] = useState(false);
  const action = useAction();
  const linked = !!user.authenticator_enabled;
  const busy = action.busy;

  function clear() {
    setSecret("");
    setInput("");
    setReplacing(false);
    setCodes([]);
    action.setError("");
  }

  function start() {
    if (busy) return;
    if (linked) return setReplacing(true);
    void action.run("start", async () => {
      if (!user.mfa_enabled) {
        await api.enableMfa();
        onChanged({ ...user, mfa_enabled: true });
      } else {
        const setup = await api.enrollMfa();
        setSecret(setup.secret);
      }
    }, err => {
      if (outcomeUnknown(err) || (err instanceof ApiError && err.status === 409)) setCheck(true);
      return failure(err, "Couldn’t start verification. Refresh and check your account.", true);
    });
  }

  function submit() {
    if (busy) return;
    if (input.trim().length < 6) return action.setError("Enter your verification code.");
    Keyboard.dismiss();
    void action.run("confirm", async () => {
      const result = replacing ? await api.regenerateRecoveryCodes(input.trim()) : await api.activateMfa(input.trim());
      clear();
      setCodes(result.recovery_codes);
      onChanged({ ...user, mfa_enabled: true, authenticator_enabled: true });
    }, err => {
      setInput("");
      if (outcomeUnknown(err) || (err instanceof ApiError && err.status === 409)) {
        clear();
        setCheck(true);
        return "Refresh to check if verification changed. Keep your authenticator and replace any recovery codes you missed.";
      }
      return failure(err, "Check the code in your authenticator and try again.");
    });
  }

  return (
    <View style={ui.form}>
      <Text style={ui.heading} accessibilityRole="header">Two-step verification</Text>
      {check ? (
        <Action label="Refresh verification" secondary disabled={busy} busy={busy} onPress={() =>
          action.run("refresh", async () => {
            const profile = await api.me();
            onChanged(profile);
            setCheck(false);
          }, err => failure(err, "Refresh failed. Check your connection and try again."))} />
      ) : codes.length ? (
        <>
          <Text style={ui.title} accessibilityLiveRegion="polite">Authenticator enabled</Text>
          <Text style={ui.detail}>Save these recovery codes somewhere safe. Each works once. They won’t be shown again.</Text>
          <Text selectable style={[ui.body, { fontVariant: ["tabular-nums"], lineHeight: 26 }]}>{codes.join("\n")}</Text>
          <Action label="I’ve saved my codes" onPress={() => { clear(); onContinue?.(); }} />
        </>
      ) : secret || replacing ? (
        <>
          {secret ? (
            <>
              <Text style={ui.detail}>In your authenticator app, add a time-based account named Woney. Enter this private setup key.</Text>
              <Text selectable style={[ui.title, { letterSpacing: 1 }]}>{secret}</Text>
              <Text style={ui.detail}>Come back here and enter the six-digit code from the app.</Text>
            </>
          ) : <Text style={ui.detail}>This replaces all previous recovery codes. Enter your current authenticator code or one unused recovery code.</Text>}
          <Field label={replacing ? "Authenticator or recovery code" : "Authenticator code"}
            keyboardType={replacing ? "default" : "number-pad"} textContentType="oneTimeCode" autoComplete="one-time-code"
            autoCorrect={false} autoCapitalize="characters" maxLength={replacing ? 32 : 6} editable={!busy}
            value={input} onChangeText={text => { setInput(replacing ? text : text.replace(/\D/g, "")); action.setError(""); }}
            onSubmitEditing={submit} />
          <Action label={replacing ? "Replace recovery codes" : "Confirm authenticator"}
            disabled={busy || input.trim().length < 6} busy={busy} onPress={submit} />
          <Link label="Cancel" onPress={clear} disabled={busy} />
        </>
      ) : (
        <>
          <Text style={ui.detail}>{linked ? "Use your authenticator or a recovery code when signing in."
            : user.mfa_enabled ? "Email verification is on. You can use an authenticator instead of email for future sign-ins."
            : "Protect your next sign-in with a code sent to your email."}</Text>
          <Action secondary={!onContinue} label={linked ? "Regenerate recovery codes" : user.mfa_enabled ? "Add authenticator app" : "Turn on email MFA"}
            onPress={start} disabled={busy} busy={busy} />
          {onContinue && <Link label={linked ? "Continue" : "Keep using email codes"} onPress={onContinue} disabled={busy} />}
        </>
      )}
      <Notice message={action.error} />
    </View>
  );
}
