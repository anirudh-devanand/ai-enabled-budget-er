import { useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, Linking, ScrollView, Text, TextInput, View } from "react-native";
import { ApiError, isMfaChallenge, type MfaChallengeResponse, type UserResponse } from "@woney/api-client";
import { api } from "../api";
import { Action, Engraving, Field, Link, Notice, ui, Wordmark } from "../components/Ledger";
import { PasswordStrength } from "../components/ui";
import { colors, passwordScore } from "../theme";
import { VerificationSetup } from "./VerificationSetup";
import { webOrigin } from "../mobile";
import { failure, outcomeUnknown, useAction, useData } from "./data";

type Mode = "login" | "register" | "reset";
type Challenge = MfaChallengeResponse & { deadline: number };

export function AuthScreen({ onSignedIn }: { onSignedIn: (user: UserResponse) => void }) {
  const [mode, setMode] = useState<Mode>("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const options = useData(useCallback(() => api.listOAuthProviders(), []));
  const signupClosed = options.data?.email_signup_available === false;
  const [pairing, setPairing] = useState(false);
  const [welcome, setWelcome] = useState<UserResponse>();
  const newAccount = useRef(false);
  const [challenge, setChallenge] = useState<Challenge>();
  const [authenticator, setAuthenticator] = useState(false);
  const [code, setCode] = useState("");
  const [note, setNote] = useState("");
  const action = useAction();
  const scroll = useRef<ScrollView>(null);
  const emailInput = useRef<TextInput>(null);
  const passInput = useRef<TextInput>(null);
  const otpInput = useRef<TextInput>(null);
  const busy = action.busy;
  const reset = mode === "reset";
  const register = mode === "register";

  function show(next: Mode) {
    setMode(next);
    setPairing(false);
    newAccount.current = false;
    scroll.current?.scrollTo({ y: 0, animated: false });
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

  function begin(next: MfaChallengeResponse, created = newAccount.current) {
    show("login");
    newAccount.current = created;
    setAuthenticator(next.primary_method === "totp");
    setChallenge({ ...next, deadline: Date.now() + (next.expires_in_seconds ?? 300) * 1000 });
  }

  const change = (fn: (text: string) => void) => (text: string) => {
    fn(text);
    setNote("");
    action.setError("");
  };

  function openProvider(provider: string) {
    if (busy || (register && signupClosed) || !["google", "apple"].includes(provider)) return;
    Keyboard.dismiss();
    void action.run(provider, async () => {
      const origin = webOrigin(process.env.EXPO_PUBLIC_WEB_URL);
      if (!/^https:\/\/[a-z0-9.-]+$/i.test(origin)) throw new Error();
      setPassword("");
      setCode("");
      setNote("");
      setPairing(true);
      newAccount.current = register;
      const option = options.data?.providers.find(p => p.id === provider);
      const path = provider === "google" && option?.client_id && !option.auth_url
        ? "/login/google?mobile=1" : "/login?mobile=" + provider;
      await Linking.openURL(origin + path + "&intent=" + (register ? "signup" : "login"));
    }, () => {
      setPairing(false);
      return "Couldn’t open the browser. Try signing in with email.";
    });
  }

  function submit() {
    if (busy) return;
    if (pairing) {
      if (!/^[A-Z0-9]{12}$/.test(code.toUpperCase().replace(/[\s-]/g, ""))) {
        action.setError("Enter the 12 letters and numbers shown in your browser.");
        otpInput.current?.focus();
        return;
      }
      Keyboard.dismiss();
      void action.run("submit", async () => {
        const next = await api.claimMobileHandoff(code);
        begin(next);
      }, err => {
        setCode("");
        if (err instanceof ApiError && err.status === 429) return failure(err, "");
        return "Couldn’t pair this sign-in. Check your code or return to sign in and start again.";
      });
      return;
    }
    if (register && signupClosed) return;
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
          begin(result, accountCreated);
          return;
        }
      }
      signedIn = true;
      const offer = newAccount.current || accountCreated;
      show("login");
      const profile = await api.me();
      if (offer && !profile.authenticator_enabled) setWelcome(profile);
      else onSignedIn(profile);
    }, (err) => {
      if (signedIn) return "Your profile couldn’t load. Please sign in again.";
      if (accountCreated) {
        show("login");
        return "Your account was created. Sign in again to request your verification code.";
      }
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

  if (welcome) return (
    <ScrollView contentContainerStyle={ui.sheet} keyboardShouldPersistTaps="handled">
      <Text style={ui.mast} accessibilityRole="header">You’re verified.</Text>
      <VerificationSetup user={welcome} onChanged={setWelcome} onContinue={() => onSignedIn(welcome)} />
    </ScrollView>
  );

  const title = pairing ? "Pair your phone" : challenge ? "Confirm it’s you" : register ? "Create an account" : reset ? "Reset password" : "Welcome back";
  const button = pairing ? "Pair and continue" : challenge ? "Verify" : register ? "Create account" : reset ? "Send reset link" : "Sign in";
  const inline = challenge?.primary_method === "inline";
  return (
    <ScrollView ref={scroll} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" style={{ backgroundColor: colors.card }}
      contentContainerStyle={{ flexGrow: 1 }}>
      <View style={{ backgroundColor: colors.text, paddingHorizontal: 26, paddingTop: 36, paddingBottom: 67, gap: 4 }}>
        <Wordmark large />
        <Text style={[ui.body, { color: colors.mint }]}>Money, made clear.</Text>
        <Engraving />
      </View>
      <View style={[ui.sheet, { maxWidth: 460, paddingHorizontal: 24, paddingTop: 31 }]}>
        <Text accessibilityRole="header" style={[ui.mast, { fontSize: 31 }]}>{title}</Text>
        {pairing ? (
          <>
            <Text style={ui.detail}>Finish in your browser, then enter the one-time pairing code shown there. Keep this code private.</Text>
            <Field ref={otpInput} label="Pairing code" placeholder="XXXX-XXXX-XXXX" value={code}
              onChangeText={change(setCode)} editable={!busy} maxLength={16} autoCapitalize="characters"
              autoCorrect={false} autoComplete="off" onSubmitEditing={submit} />
          </>
        ) : challenge ? (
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
            {!reset && <>
              {signupClosed && <Text style={ui.detail}>Woney is in private beta. Sign in with your existing account.</Text>}
              {register && <Text style={ui.detail}>We’ll send you a verification code, then you can add an authenticator app.</Text>}
              {options.data?.providers.filter(p => p.enabled && (p.auth_url || (p.id === "google" && p.client_id)) && ["google", "apple"].includes(p.id)).map(p => (
                <Action key={p.id} label={"Continue with " + (p.id === "apple" ? "Apple" : "Google")} secondary
                  disabled={busy} hint="Opens your browser. Return here to verify." busy={action.pending === p.id}
                  onPress={() => openProvider(p.id)} />
              ))}
              {options.error && <Notice message="Couldn’t check sign-in options. You can still try email." retry={options.refresh} />}
            </>}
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
        {pairing || challenge || register || reset ?
          <Link label="Back to sign in" disabled={busy} onPress={() => show("login")} /> :
          <View style={{ gap: 4 }}>
            <Link label="Forgot password?" disabled={busy} onPress={() => show("reset")} />
            {!!options.data && !signupClosed && <Action label="Create an account" secondary disabled={busy || options.busy} onPress={() => show("register")} />}
          </View>}
      </View>
    </ScrollView>
  );
}
