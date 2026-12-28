import type { ViewSpec } from "./explore";
import type { AISettings, MessageResponse } from "./types";

export function aiProviderName(settings?: AISettings) {
  if (settings?.provider === "presets") return "Saved GPT suggestions";
  if (settings?.provider === "openai") return "OpenAI";
  if (settings?.provider === "anthropic") return "Anthropic";
  return "Cloud AI";
}

export function aiDisclosure(settings?: AISettings) {
  if (settings?.generated_chat) return settings.available
    ? "When you turn on AI assistance, OpenAI writes replies from broad patterns and anonymous placeholders. Woney adds the amounts and names here. Questions, statements and exact figures stay out of model requests."
    : "AI chat is unavailable. You can still use charts, filters and reports.";
  if (settings?.provider === "presets")
    return "Woney uses saved GPT suggestions for charts, categories and next steps. No data goes to an external model.";
  if (!settings?.available) return "AI suggestions are currently unavailable.";
  return aiProviderName(settings) + " can suggest charts, categories and next steps from preset labels and broad patterns. Your questions, statements, merchant names and exact amounts stay with Woney.";
}

export type SuggestionSource = "rule" | "model" | "preset" | "local";
export function suggestionLabel(source: SuggestionSource) {
  if (source === "model") return "AI suggestion";
  if (source === "preset") return "Saved suggestion";
  if (source === "rule") return "Based on past corrections";
  return "Local suggestion";
}

// Only the final paragraph can be a suggested next step. Woney calculates the figures.
export function splitReply(message: MessageResponse) {
  const boundary = message.content.lastIndexOf("\n\n");
  const source = message.tool_name === "preset_suggestion" ? "preset"
    : message.tool_name === "ai_suggestion" ? "model" : null;
  if (message.role !== "assistant" || !source || boundary < 1) return { answer: message.content };
  return {
    answer: message.content.slice(0, boundary),
    label: suggestionLabel(source),
    tip: message.content.slice(boundary + 2),
  };
}

// Keep attribution on the exact prompt result, outside serialized filters.
// Editing or resetting creates a new view, so it cannot inherit an old label.
type Source = "chart" | "group" | "local" | "fallback";
const sources = new WeakMap<Partial<ViewSpec>, { source: Source; saved: boolean }>();

export function recordViewSource(view: ViewSpec, source: Source, saved = false) {
  sources.set(view, { source, saved });
  return view;
}

// Screens that normalize a prompt before display may discard unsupported suggestions.
export function normalizePrompt(original: Partial<ViewSpec>, applied: ViewSpec, supportsGrouping = true) {
  const attribution = sources.get(original);
  if (!attribution) return applied;
  const { source, saved } = attribution;
  const discarded =
    (source === "chart" && original.chart !== applied.chart) ||
    (source === "group" && (!supportsGrouping || original.group !== applied.group));
  return recordViewSource(applied, discarded ? "local" : source, saved);
}

export function viewSourceText(view: ViewSpec) {
  const attribution = sources.get(view);
  if (!attribution) return;
  const { source, saved } = attribution;
  if (source === "fallback") return "Suggestion unavailable. View set locally.";
  if (source === "chart") {
    const target = view.chart === "list" ? "list view" : "chart";
    return saved ? "Saved GPT suggestion for this " + target + "." : "AI chose the " + target + ".";
  }
  if (source === "group" && view.chart !== "line" && view.chart !== "list" && !view.compare)
    return saved ? "Saved GPT suggestion for this grouping." : "AI chose the grouping.";
  return "View set locally.";
}

export function chatError(error: unknown): string | undefined {
  const code = (error as { data?: { detail?: { code?: unknown } } } | null)?.data?.detail?.code;
  switch (code) {
    case "AI_CONSENT_REQUIRED": return "Turn on AI assistance in Account to get a generated reply. Charts and filters work without it.";
    case "AI_BUDGET_EXHAUSTED": return "Woney’s shared AI allowance is used up. You can still explore reports and filters.";
    case "AI_LIMIT_REACHED": return "The assistant has reached its request limit. Try again later.";
    case "AI_UNAVAILABLE": return "Woney couldn’t get a verified reply from OpenAI. Try again later or use a report.";
    case "AI_NO_DATA": return "No matching records were found. Try another date range or load sample activity.";
    case "AI_NEEDS_DETAIL": return "Ask about your spending, income, balances, budget or goals. Include a merchant or time period to narrow the question.";
    default: return undefined;
  }
}
