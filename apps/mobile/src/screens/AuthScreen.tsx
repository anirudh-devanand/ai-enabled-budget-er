import { useEffect, useRef, useState } from "react";
import { Keyboard, ScrollView, Text, TextInput, View } from "react-native";
import { ApiError, isMfaChallenge, type MfaChallengeResponse, type UserResponse } from "@woney/api-client";
import { api } from "../api";
import { Action, Engraving, Field, Link, Notice, ui, Wordmark } from "../components/Ledger";
import { PasswordStrength } from "../components/ui";
import { colors, passwordScore } from "../theme";
import { failure, outcomeUnknown, useAction } from "./data";

type Mode = "login" | "register" | "reset";
type Challenge = MfaChallengeResponse & { deadline: number };

export function AuthScreen({ onSignedIn }: { onSignedIn: (user: UserResponse) => void }) {
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [challenge, setChallenge] = useState<Challenge>();
  const [authenticator, setAuthenticator] = useState(false);
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const action = useAction();
  const emailInput = useRef<TextInput>(null);
  const passInput = useRef<TextInput>(null);
  const otpInput = useRef<TextInput>(null);
  const busy = action.busy;
  const reset = mode === "reset";
  const register = mode === "register";

  function show(next: Mode) {
    setMode(next);
    setChallenge(undefined);
    setPassword("");
    setCode("");
    setNote("");
    action.setError("");
  }

  useEffect(() => {
    if (!challenge || busy) return;
    const timer = setTimeout(() => {
      setChallenge(undefined);
      setCode("");
      setNote("");
      action.setError("That code expired. Sign in again for a new code.");
    }, Math.max(0, challenge.deadline - Date.now()));
    return () => clearTimeout(timer);
  }, [challenge, busy, action.setError]);

  function begin(next: MfaChallengeResponse) {
    show("login");
    setAuthenticator(next.primary_method === "totp");
    setChallenge({ ...next, deadline: Date.now() + (next.expires_in_seconds ?? 300) * 1000 });
  }

  const change = (fn: (text: string) => void) => (text: string) => {
    fn(text);
    setNote("");
    action.setError("");
  };

  function submit() {
    if (busy) return;
    const address = email.trim();
    if (!challenge && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) {
      action.setError("Enter an email address, including the domain.");
      emailInput.current?.focus();
      return;
    }
    if (!challenge && !reset && (!password || (register &&
        (password.length < 10 || password.length > 128 || passwordScore(password).score < 3)))) {
      action.setError(register ? "Use 10–128 characters and meet at least three checks." : "Enter your password.");
      passInput.current?.focus();
      return;
    }
    if (challenge && (authenticator ? code.trim().length < 6 : !/^\d{6}$/.test(code.trim()))) {
      action.setError(authenticator ? "Enter an authenticator or recovery code." : "Enter the six digits from your email.");
      otpInput.current?.focus();
      return;
    }
    Keyboard.dismiss();
    setNote("");
    let accountCreated = false;
    let signedIn = false;
    void action.run("submit", async () => {
      if (reset) {
        await api.requestPasswordReset(address);
        show("login");
        setNote("If the email matches an account, check your inbox for a reset link. Return here to sign in.");
        return;
      }
      if (register) {
        await api.register(address, password, name.trim() || address.split("@")[0].slice(0, 120));
        accountCreated = true;
        setMode("login");
      }
      if (challenge) {
        await api.verifyMfa(challenge.challenge_token, code.trim());
      } else {
        const result = await api.login(address, password);
        if (isMfaChallenge(result)) {
          begin(result);
          return;
        }
      }
      signedIn = true;
      show("login");
      onSignedIn(await api.me());
    }, (err) => {
      if (signedIn) return "Your profile couldn’t load. Please sign in again.";
      if (accountCreated) return "Your account was created. Sign in to continue.";
      if (err instanceof ApiError) {
        if (err.status === 409) return "This email already has an account. Sign in or reset your password.";
        if (err.status === 401) {
          if (challenge && /expired/i.test(err.detail)) {
            show("login");
            return "Your code expired. Please sign in again.";
          }
          return challenge ? "Check the code and try again." : "Check your email and password, then try again.";
        }
        if (err.status === 503) return "Sign-in is temporarily unavailable. Please try again later.";
      }
      if (register && outcomeUnknown(err)) {
        show("login");
        return "We couldn’t confirm account creation. Try signing in before registering again.";
      }
      return failure(err, "Check the details and try again.");
    });
  }

  const title = challenge ? "Confirm it’s you" : register ? "Create an account" : reset ? "Reset password" : "Welcome back";
  const button = challenge ? "Verify" : register ? "Create account" : reset ? "Send reset link" : "Sign in";
  const inline = challenge?.primary_method === "inline";
  return (
    <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" style={{ backgroundColor: colors.card }}
      contentContainerStyle={{ flexGrow: 1 }}>
      <View style={{ backgroundColor: colors.text, paddingHorizontal: 26, paddingTop: 36, paddingBottom: 67, gap: 4 }}>
        <Wordmark large />
        <Text style={[ui.body, { color: colors.mint }]}>Money, made clear.</Text>
        <Engraving />
      </View>
      <View style={[ui.sheet, { maxWidth: 460, paddingHorizontal: 24, paddingTop: 31 }]}>
        <Text accessibilityRole="header" style={[ui.mast, { fontSize: 31 }]}>{title}</Text>
        {challenge ? (
          <>
            <Text style={ui.detail}>
              {authenticator ? "Enter your authenticator code or a recovery code."
                : inline ? "Email delivery is unavailable."
                : "Enter the six-digit code sent to your email."}
            </Text>
            {__DEV__ && inline && !authenticator && challenge.dev_code && (
              <Text style={ui.detail}>Development code {challenge.dev_code}</Text>
            )}
            <Field ref={otpInput} label={authenticator ? "Authenticator or recovery code" : "Verification code"}
              value={code} onChangeText={change(setCode)} editable={!busy} maxLength={authenticator ? 32 : 6}
              keyboardType={authenticator ? "default" : "number-pad"} autoCapitalize="characters" autoCorrect={false}
              textContentType="oneTimeCode" autoComplete="one-time-code" onSubmitEditing={submit} />
          </>
        ) : (
          <>
            {reset && <Text style={ui.detail}>Enter your account email to request a password reset link.</Text>}
            {register && <Field label="Name (optional)" value={name} onChangeText={change(setName)} editable={!busy}
              maxLength={120} textContentType="name" autoComplete="name" returnKeyType="next"
              onSubmitEditing={() => emailInput.current?.focus()} />}
            <Field ref={emailInput} label="Email" value={email} onChangeText={change(setEmail)} editable={!busy}
              autoCapitalize="none" autoCorrect={false} keyboardType="email-address" autoComplete="username"
              textContentType="username" returnKeyType={reset ? "send" : "next"}
              onSubmitEditing={reset ? submit : () => passInput.current?.focus()} />
            {!reset && <Field ref={passInput} label="Password" value={password} onChangeText={change(setPassword)}
              secureTextEntry editable={!busy} autoCapitalize="none" autoCorrect={false}
              autoComplete={register ? "new-password" : "password"} textContentType={register ? "newPassword" : "password"}
              onSubmitEditing={submit} returnKeyType="go" />}
            {register && <PasswordStrength password={password} />}
          </>
        )}
        <Notice message={note} info />
        <Notice message={action.error} />
        <Action label={button} busy={action.pending === "submit"} disabled={busy} onPress={submit} />
        {challenge && !authenticator && (
          <Action label="Send a new code" disabled={busy} busy={action.pending === "resend"} secondary
            onPress={() => action.run("resend", async () => {
              const next = await api.resendMfa(challenge.challenge_token);
              begin(next);
              if (next.primary_method === "email") setNote("Check your inbox for a new code.");
            }, (e) => failure(e, "Couldn’t send a new code. Sign in again."))} />
        )}
        {challenge?.totp_available && challenge.primary_method !== "totp" && (
          <Link label={authenticator ? "Use an email code" : "Use an authenticator or recovery code"} disabled={busy}
            onPress={() => { setAuthenticator(!authenticator); change(setCode)(""); }} />
        )}
        {challenge || register || reset ?
          <Link label="Back to sign in" disabled={busy} onPress={() => show("login")} /> :
          <View style={{ gap: 4 }}>
            <Link label="Forgot password?" disabled={busy} onPress={() => show("reset")} />
            <Action label="Create an account" secondary disabled={busy} onPress={() => show("register")} />
          </View>}
      </View>
    </ScrollView>
  );
}
