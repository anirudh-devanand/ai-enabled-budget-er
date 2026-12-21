import { forwardRef, useState, type ReactNode } from "react";
import {
  ActivityIndicator, Platform, Pressable, RefreshControl, ScrollView, StyleSheet, Text, TextInput,
  type TextInputProps, View,
} from "react-native";
import Svg, { Defs, LinearGradient, Path, Rect, Stop } from "react-native-svg";
import { suggestedCategory, type GoalResponse, type TransactionResponse } from "@woney/api-client";
import { colors, money } from "../theme";
import { dayLabel } from "../mobile";
import { CategoryIcon } from "./ui";

export const serif = Platform.OS === "ios" ? "Georgia" : "serif";
export const ui = StyleSheet.create({
  grow: { flex: 1, minWidth: 0 },
  sheet: { paddingHorizontal: 19, paddingTop: 14, paddingBottom: 42, gap: 17, width: "100%", maxWidth: 680, alignSelf: "center" },
  paper: { backgroundColor: colors.card, paddingHorizontal: 15, borderRadius: 16 },
  form: { backgroundColor: colors.card, padding: 17, borderRadius: 16, gap: 15 },
  mast: { fontWeight: "600", fontSize: 33, color: colors.text, letterSpacing: -1.05 },
  heading: { fontWeight: "600", fontSize: 21, color: colors.text, letterSpacing: -0.55 },
  title: { color: colors.text, fontSize: 15, fontWeight: "600" },
  body: { color: colors.text, fontSize: 16, lineHeight: 23 },
  detail: { color: colors.muted, fontSize: 14, lineHeight: 20 },
  caption: { color: colors.muted, fontSize: 13, lineHeight: 19 },
  amount: { maxWidth: "100%", flexShrink: 1, color: colors.text, fontSize: 16, fontWeight: "600", fontVariant: ["tabular-nums"] },
  row: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", columnGap: 12, rowGap: 6 },
  between: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between", gap: 8 },
  entry: { paddingVertical: 14, borderTopColor: colors.border, borderTopWidth: StyleSheet.hairlineWidth, gap: 8 },
  link: { color: colors.accent, fontWeight: "600", fontSize: 14 },
  touch: { minHeight: 44, minWidth: 44, maxWidth: "100%", justifyContent: "center", alignItems: "center" },
  field: { backgroundColor: colors.card, minHeight: 50, borderWidth: 1, borderColor: colors.borderStrong, borderRadius: 10, color: colors.text, paddingVertical: 10, paddingHorizontal: 13, fontSize: 16 },
  button: { minHeight: 50, paddingVertical: 12, paddingHorizontal: 17, alignItems: "center", justifyContent: "center", backgroundColor: colors.accent, borderRadius: 100, flexDirection: "row", gap: 10 },
  choice: { borderRadius: 100, backgroundColor: colors.card, minHeight: 44, minWidth: 56, maxWidth: "100%", alignItems: "center", justifyContent: "center", paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1, borderColor: colors.border },
  track: { height: 6, borderRadius: 4, overflow: "hidden", backgroundColor: colors.border },
});

export function Wordmark({ large = false }: { large?: boolean }) {
  const color = large ? colors.card : colors.text;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: large ? 10 : 5 }}>
      <Svg width={large ? 49 : 28} height={large ? 41 : 24} accessible={false} viewBox="0 0 44 36">
        <Path d="M1 6c8-5 13 2 17 10L23 6l7 13L37 3h6L30 32l-8-14-7 14L1 6Z" fill={color} />
        <Path d="M2 11c8-6 12 7 18 10s9-1 12-3l7-4" stroke={large ? colors.text : colors.sand} strokeWidth={1.7} fill="none" />
      </Svg>
      <Text style={{ fontFamily: serif, color, fontSize: large ? 45 : 25, letterSpacing: -0.9 }}>Woney</Text>
    </View>
  );
}

export function WarmHeader() {
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", top: 0, left: 0, right: 0, height: 265 }}>
      <Svg accessible={false} width="100%" height="100%">
        <Defs>
          <LinearGradient id="warmTop" x1="0" y1="0" x2="0" y2="100%">
            <Stop offset="0" stopColor={colors.sand} />
            <Stop offset="1" stopColor={colors.bg} />
          </LinearGradient>
        </Defs>
        <Rect width="100%" height="100%" fill="url(#warmTop)" />
      </Svg>
    </View>
  );
}

const icons = {
  account: "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0 M15.5 9a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0 M5 19a8 7 0 0 1 14 0",
  insights: "M3 21h18M6 17V9m6 8V3m6 14v-5",
  plan: "M5 4h14v17H5z M8 2v4m8-4v4 M5 9h14 M9 15l2 2 4-5",
  filter: "M3 7h5m4 0h9M3 17h9m4 0h5 M8 4v6h4V4z M12 14v6h4v-6z",
  prompt: "M4 19h16M5 14l10-10 4 4-10 10H5z M13 6l4 4",
  attach: "M19 10l-8 8a5 5 0 0 1-7-7l9-9a3.5 3.5 0 0 1 5 5L9 16a2 2 0 0 1-3-3l7-7",
  eye: "M2 12Q12-3 22 12Q12 27 2 12Z M15.1 12a3.1 3.1 0 1 1-6.2 0a3.1 3.1 0 1 1 6.2 0",
  masked: "M3 3l18 18 M9 5Q16 3 22 12L19 15 M16 18Q8 22 2 12l3-4 M9 9a4 4 0 0 0 6 6",
  investment: "M4 20V4 M4 20h17 M7 14l4-5 4 3 5-7 M16 5h4v4",
  card: "M3 5h18v14H3z M3 10h18 M6 15h5",
  plus: "M5 12h14M12 5v14",
  home: "M3 10 12 3l9 7v10H3z M9 20v-7h6v7",
  txns: "M3 8h17l-4-4 M21 16H4l4 4",
  budgets: "M10 3a9 9 0 1 0 11 11H10z M14 2v8h8a9 9 0 0 0-8-8z",
  goals: "M12 3a9 9 0 1 0 9 9 M12 7a5 5 0 1 0 5 5 M12 12l9-9m-1 1-4 .5V8h3.5z",
  assistant: "M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-5 3v-3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2z M7 9h10m-10 4h5",
  connect: "M2 9l10-6 10 6z M6 12v6m6-6v6m6-6v6M3 21h18",
  sync: "M20 9a8.6 8.6 0 0 0-15-3l-2 3m0-5v5h5 M4 15a8.6 8.6 0 0 0 15 3l2-3m0 5v-5h-5",
  external: "M13 4h7v7 M20 4 9 15 M9 5H4v15h15v-5",
};
export function Icon({ name, color = colors.text, active = false }: { name: keyof typeof icons; color?: string; active?: boolean }) {
  return (
    <Svg accessible={false} width={23} height={23} viewBox="0 0 24 24">
      <Path d={icons[name]} fill="none" stroke={color} strokeWidth={active ? 2.25 : 1.6} strokeLinecap="round" strokeLinejoin="round" />
    </Svg>
  );
}

/** Two interlacing runs of engraved curves, anchored below the financial content. */
export function Engraving() {
  return (
    <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
      style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 54 }}>
      <Svg accessible={false} viewBox="0 0 330 54" width="100%" height="100%" preserveAspectRatio="none">
        {Array.from({ length: 21 }, (_, i) => (
          <Path key={i}
            d={`M-4 ${30 + i * 2} C 63 ${5 + i * 3}, 104 ${62 - i * 2}, 177 ${38 + i * 1.5} S 263 ${-12 + i * 4}, 336 ${9 + i * 2}`}
            stroke={i % 7 === 0 ? colors.gold : colors.mint} opacity={i % 7 === 0 ? 0.95 : 0.5}
            strokeWidth={i % 7 === 0 ? 1.25 : 0.65} fill="none" />
        ))}
      </Svg>
    </View>
  );
}

type ActionProps = {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  hint?: string;
};

export function Action({ label, onPress, disabled, busy, hint, secondary }: ActionProps & { secondary?: boolean }) {
  const inactive = disabled || busy;
  const color = secondary ? colors.text : colors.card;
  return (
    <Pressable accessibilityLabel={label} accessibilityHint={hint} accessibilityRole="button"
      accessibilityState={{ busy, disabled: !!inactive }} disabled={inactive} onPress={onPress}
      style={({ pressed }) => [ui.button, secondary && { backgroundColor: colors.card, borderWidth: 1, borderColor: colors.border }, { opacity: pressed ? 0.72 : inactive && !busy ? 0.52 : 1 }]}>
      {busy && <ActivityIndicator color={color} />}
      <Text style={{ fontWeight: "700", fontSize: 16, color, textAlign: "center", flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
}

export function Link({ label, onPress, disabled, hint }: ActionProps) {
  return (
    <Pressable accessibilityRole="button" accessibilityHint={hint} accessibilityState={{ disabled }}
      style={({ pressed }) => [ui.touch, { opacity: disabled || pressed ? 0.55 : 1 }]} onPress={onPress} disabled={disabled}>
      <Text style={ui.link}>{label}</Text>
    </Pressable>
  );
}

export function Choice({ label, selected, onPress, disabled }: ActionProps & { selected: boolean }) {
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => [ui.choice, selected && { backgroundColor: colors.text, borderColor: colors.text }, { opacity: pressed || disabled ? 0.65 : 1 }]}>
      <Text style={[ui.title, selected && { color: colors.card }]}>{label}</Text>
    </Pressable>
  );
}

export const Field = forwardRef<TextInput, TextInputProps & { label: string }>(function Field({ label, ...props }, ref) {
  const [focused, setFocused] = useState(false);
  return (
    <View style={{ gap: 6 }}>
      <Text accessible={false} style={ui.title}>{label}</Text>
      <TextInput ref={ref} accessibilityLabel={label} placeholderTextColor={colors.muted} selectionColor={colors.accent}
        {...props} onFocus={(e) => { setFocused(true); props.onFocus?.(e); }}
        onBlur={(e) => { setFocused(false); props.onBlur?.(e); }}
        style={[ui.field, focused && { borderColor: colors.accent, backgroundColor: colors.bg }, props.style]} />
    </View>
  );
});

export function Notice({ message, retry, info = false }: { message?: string; retry?: () => void; info?: boolean }) {
  if (!message) return null;
  return (
    <View style={{ backgroundColor: info ? colors.accentSoft : colors.dangerSoft, borderRadius: 10, padding: 13 }}>
      <Text accessibilityRole={info ? undefined : "alert"} accessibilityLiveRegion="polite"
        style={[ui.detail, { color: info ? colors.text : colors.danger }]}>{message}</Text>
      {retry && <Link label="Try again" onPress={retry} />}
    </View>
  );
}

export function Page({ title, subtitle, resource, children, blocked = false }: {
  title?: string; subtitle?: string; children: ReactNode; blocked?: boolean;
  resource?: { busy: boolean; data?: unknown; refresh: () => void; error?: string };
}) {
  const initial = resource && !resource.data;
  return (
    <ScrollView contentContainerStyle={ui.sheet} keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
      refreshControl={resource && !blocked ? (
        <RefreshControl refreshing={resource.busy && !initial} onRefresh={resource.refresh} tintColor={colors.accent} />
      ) : undefined}>
      {title && <View style={{ gap: 5 }}>
        <Text accessibilityRole="header" style={ui.mast}>{title}</Text>
        {subtitle && <Text style={ui.detail}>{subtitle}</Text>}
      </View>}
      {initial && resource.busy && (
        <View accessible accessibilityLabel="Loading" accessibilityState={{ busy: true }} style={{ gap: 14 }}>
          <ActivityIndicator color={colors.accent} />
          {[84, 54, 54].map((height, i) => <View key={i} style={{ height, backgroundColor: colors.border, borderRadius: 12 }} />)}
        </View>
      )}
      {resource?.error && <Notice message={initial ? resource.error : `Earlier data shown. ${resource.error}`}
        retry={blocked ? undefined : resource.refresh} />}
      {!initial && children}
    </ScrollView>
  );
}

export function Progress({ value, label, danger }: { value: number; label: string; danger?: boolean }) {
  const bounded = Math.max(0, Math.min(Number.isFinite(value) ? value : 0, 100));
  return (
    <View style={ui.track} accessible accessibilityRole="progressbar" accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: Math.round(bounded) }}>
      <View style={{ width: `${bounded}%`, height: "100%", backgroundColor: danger ? colors.danger : colors.positive }} />
    </View>
  );
}

export function GoalLine({ goal, hidden = false }: { goal: GoalResponse; hidden?: boolean }) {
  const pct = goal.progress_pct ?? 0;
  if (hidden) return <View style={ui.between}><Text style={ui.title}>{goal.name}</Text><Masked /></View>;
  return (
    <View style={{ gap: 9 }}>
      <View style={ui.between}>
        <Text style={[ui.title, { flexShrink: 1 }]}>{goal.name}</Text>
        <Text style={ui.amount}>{Math.round(pct)}%</Text>
      </View>
      <Progress value={pct} label={goal.name} />
      <Text style={ui.detail}>{money(goal.current_amount, goal.currency)} of {money(goal.target_amount, goal.currency)}</Text>
      {goal.target_date && <Text style={ui.caption}>Target date {dayLabel(goal.target_date)}</Text>}
    </View>
  );
}

export function Masked() {
  return <Text accessibilityLabel="Amount hidden" style={ui.amount}>••••</Text>;
}

export function TransactionLine({ item, hidden = false }: { item: TransactionResponse; hidden?: boolean }) {
  return (
    <View style={[ui.entry, ui.row]} accessible>
      <CategoryIcon name={item.category_name} />
      <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 105 }}>
        <Text style={ui.title}>{item.display_name}</Text>
        <Text style={ui.caption}>{dayLabel(item.date)}{item.category_name ? `, ${item.category_name}` :
          !hidden && suggestedCategory(item) !== "Uncategorized" ? `, ${suggestedCategory(item)} (suggested)` : ""}</Text>
        {item.needs_review && <Text style={[ui.caption, { color: colors.warning }]}>Needs review</Text>}
      </View>
      {hidden ? <Masked /> : <Text style={[ui.amount, { marginLeft: "auto", flexShrink: 1 }, Number(item.amount) > 0 && { color: colors.positive }]}>
        {Number(item.amount) > 0 ? "+" : ""}{money(item.amount, item.currency)}
      </Text>}
    </View>
  );
}
