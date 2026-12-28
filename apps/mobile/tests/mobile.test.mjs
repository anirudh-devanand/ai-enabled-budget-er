// Node 22.13 or later. No live accounts or device state required.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import "../../../packages/api-client/tests/budgetDraft.test.mjs";
import { allowCloudAI, bankSyncLabel, canManageBank, manageBanksUrl, cashReportRows, connectUrl, dayLabel, flowCurrencies, initialRowSelection, isInvestment, monthlyTargets, outdated, statementType, syncedAt, validGoalAmount } from "../src/mobile.ts";
import { analyzeView, assistantReportPrompt, defaultView, parseViewPrompt } from "../../../packages/api-client/src/explore.ts";
import { aiDisclosure, aiProviderName, normalizePrompt, recordViewSource, splitReply, suggestionLabel, viewSourceText } from "../../../packages/api-client/src/assistant.ts";
import { money, passwordScore } from "../src/theme.ts";

test("bank, brokerage and CSV handoffs use the current domain without account identifiers", () => {
  for (const method of ["plaid", "flinks", "brokerages", "csv"]) {
    const expected = "https://woneyai.vercel.app/connect?tab=" + method;
    assert.equal(connectUrl(method), expected);
    assert.equal(connectUrl(method, "https://woneyai.vercel.app/connect/"), expected);
    assert.equal(connectUrl(method, "https://woneyai.vercel.app/"), expected);
  }
  assert.equal(connectUrl("plaid", "http://localhost:3000/"), "http://localhost:3000/connect?tab=plaid");
  assert.throws(() => connectUrl("plaid", "https://example.com/login"));
  assert.throws(() => connectUrl("plaid", "file:///connect"));
});

test("EAS preview and release link to the same deployed web app", () => {
  const { build } = JSON.parse(readFileSync(new URL("../eas.json", import.meta.url), "utf8"));
  for (const profile of [build.preview, build.production]) {
    assert.equal(profile.env.EXPO_PUBLIC_WEB_URL, "https://woneyai.vercel.app");
  }
});

test("balances distinguish missing money, zero, debt and ambiguous dollar amounts", () => {
  assert.equal(money(null, "CAD"), "Unavailable");
  assert.equal(money("", "CAD"), "Unavailable");
  assert.equal(money("n/a", "CAD"), "Unavailable");
  assert.equal(money("12", "XXX"), "Currency unavailable");
  assert.equal(money("0", "CAD").replace(/\s/g, " "), "CAD 0.00");
  assert.equal(money("-12.34", "USD").replace(/\s/g, " "), "-USD 12.34");
  assert.equal(money("1200.2", "cad").replace(/\s/g, " "), "CAD 1,200.20");
});

test("dates keep the local banking day and missing sync dates stay unknown", () => {
  assert.match(dayLabel("2026-08-11"), /11/);
  assert.equal(syncedAt(""), "Sync time unavailable");
  assert.equal(syncedAt("not-a-date"), "Sync time unavailable");
});

test("only a successful recent sync counts as current", () => {
  const now = Date.parse("2026-08-11T18:00:00Z");
  const recent = "2026-08-11T17:59:00Z";
  assert.equal(outdated("active", recent, now), false);
  for (const value of [null, undefined, "invalid", "2026-08-10T18:00:00Z"]) {
    assert.equal(outdated("active", value, now), true);
  }
  assert.equal(outdated("error", recent, now), true);
  assert.equal(outdated("pending", recent, now), true);
});

test("group brokerage and investment accounts separately from daily accounts", () => {
  assert.equal(isInvestment({ type: "investment", provider: "plaid" }), true);
  assert.equal(isInvestment({ type: "TFSA", provider: "snaptrade" }), true);
  assert.equal(isInvestment({ type: "Savings" }), false);
  assert.equal(isInvestment({ type: "chequing", provider: "plaid" }), false);
});

test("cash flow offers CAD and USD plus distinct, known currencies on visible cash accounts", () => {
  const bank = { type: "chequing", hidden: false };
  assert.deepEqual(flowCurrencies([]), ["CAD", "USD"]);
  assert.deepEqual(flowCurrencies([
    ...["cad", " usd ", "eur", "EUR", "XXX", "", "AB1"].map((currency) => ({ ...bank, currency })),
    { ...bank, hidden: true, currency: "JPY" },
    { ...bank, type: "investment", currency: "GBP" },
    { ...bank, provider: "snaptrade", currency: "AUD" },
  ]), ["CAD", "USD", "EUR"]);
});

test("goal inputs reject confusing grouping, negative numbers, zero and excess digits", () => {
  for (const value of ["", "0", "0.00", "-18", "1e2", "1,000", "05.777", "1000000000000"]) {
    assert.equal(validGoalAmount(value), null);
  }
  assert.equal(validGoalAmount(" 12,90 "), "12.90");
  assert.equal(validGoalAmount("5"), "5");
  assert.equal(validGoalAmount("0.01"), "0.01");
});

test("budget search includes split labels while actuals and remaining amounts stay at category level", () => {
  const target = { category_id: "dining", target: "120.00", actual: "40.32", remaining: "79.68" };
  const other = { category_id: "food", target: "200.00", actual: "80.00", remaining: "120.00" };
  const allocations = [
    { category_id: "dining", label: "Work lunches", amount: "80.00" },
    { category_id: "food", label: "Groceries", amount: "200.00" },
    { category_id: "dining", label: "Date night", amount: "40.00" },
  ];
  const names = { dining: "Restaurants", food: "Groceries" };
  const rows = monthlyTargets({ categories: [target, other], allocations }, names);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], { ...target, name: "Restaurants", breakdown: [allocations[0], allocations[2]],
    search: "Restaurants Work lunches Date night" });
  assert.deepEqual(rows[1].breakdown, []);
  assert.deepEqual(monthlyTargets({ categories: [other] }, names), [rows[1]]);
  assert.deepEqual(monthlyTargets(null, names), []);
});

test("registration feedback includes length, casing and number or symbol", () => {
  assert.equal(passwordScore("long example Phrase").score, 4);
  assert.equal(passwordScore("thelowercase").score, 2);
});

test("document selection accepts only PDF/CSV and checks known file sizes before upload", () => {
  assert.equal(statementType("Statement.PDF", 5_000_000), "application/pdf");
  assert.equal(statementType("January.CsV"), "text/csv");
  assert.equal(statementType("report.pdf.txt", 800), null);
  assert.equal(statementType("empty.pdf", 0), null);
  assert.equal(statementType("huge.csv", 5_000_001), null);
});

test("preview does not select duplicates or previously imported rows by default", () => {
  assert.deepEqual(initialRowSelection([
    { id: "a", duplicate: false, already_imported: false },
    { id: "b", duplicate: true, already_imported: false },
    { id: "c", duplicate: false, already_imported: true },
  ]), ["a"]);
});

test("cloud requests stay off until available, opted in and confirmed", () => {
  const on = { enabled: true, available: true };
  assert.equal(allowCloudAI(), false);
  assert.equal(allowCloudAI({ ...on, enabled: false }), false);
  assert.equal(allowCloudAI({ ...on, available: false }), false);
  assert.equal(allowCloudAI(on, true), false);
  assert.equal(allowCloudAI(on, false, "Offline"), false);
  assert.equal(allowCloudAI(on), true);
});

test("mobile chart prompts split delivery from other restaurants, preserving currency and period", () => {
  const view = defaultView("CAD", 30, new Date("2026-11-30T12:00:00"));
  const rows = [
    ["UBER EATS", "-20.00"], ["Pizza Bistro", "-82.00"], ["Uber Eats", "-17.00"],
    ["Uber Eats", "-8.00", "USD"], ["Uber Eats", "-9.00", "CAD", "2026-10-31"], ["AMZN Mktp", "-5.00"],
  ].map(([display_name, amount, currency = "CAD", date = "2026-11-26"], i) => ({
    display_name, amount, currency, date, id: String(i), raw_description: display_name, category_name: null,
  }));
  const comparison = parseViewPrompt("Compare Uber Eats vs other restaurants as a bar chart", view);
  const result = analyzeView(rows, comparison);
  assert.deepEqual(result.spending.map((x) => x.amount), ["82.00", "37.00"]);
  assert.equal(result.sankey.spending_total, 119);
  const pie = parseViewPrompt("Amazon as a pie chart", comparison);
  assert.equal(pie.chart, "pie");
  assert.equal(analyzeView(rows, pie).sankey.spending_total, 5);
});

test("Assistant routes visual requests to reports and keeps ordinary messages in chat", () => {
  for (const text of ["What are my balances?", "List my goals", "How much did I spend on groceries?", "How much did I earn?"]) {
    assert.equal(assistantReportPrompt(text), undefined);
  }
  for (const text of ["Uber Eats vs other restaurants", "Amazon versus groceries", "Show my spending by merchant"]) {
    assert.equal(assistantReportPrompt(text), text);
  }
  for (const [text, chart] of [
    ["Show me a pie chart by merchant", "pie"], ["Cash flow as a Sankey", "sankey"],
    ["Bar chart of groceries", "bar"], ["Line graph over time", "line"], ["List my transactions", "list"],
    ["Show me a list of Amazon transactions this month", "list"], ["Amazon as a list", "list"],
  ]) {
    assert.equal(parseViewPrompt(assistantReportPrompt(text), defaultView()).chart, chart);
  }
});

test("Insights and Assistant exclude investment activity, including uploads, before computing each currency", async () => {
  const source = {
    async listAccounts(id, includeHidden) {
      assert.equal(id, "synthetic");
      assert.equal(includeHidden, true);
      return [
        { id: "bank", type: "chequing" }, { id: "card", type: "credit" },
        { id: "file", type: "investment", provider: "csv" }, { id: "broker", type: "Brokerage" },
        { id: "fund", type: "securities" }, { id: "linked", type: "other", provider: "snaptrade" },
      ];
    },
    async listAllTransactions(id) {
      assert.equal(id, "synthetic");
      return [
        ["bank", "-21.00"], ["card", "-44.00", "Pizza Bistro"], ["bank", "-17.00", "Uber Eats", "USD"],
        ["file", "-5500"], ["broker", "650"], ["fund", "-300"], ["linked", "18"], ["unknown", "-100"],
      ].map(([account_id, amount, display_name = "Uber Eats", currency = "CAD"], index) => ({
        id: String(index), account_id, amount, display_name, currency, raw_description: display_name,
        category_name: null, date: "2026-11-22",
      }));
    },
  };
  const rows = await cashReportRows(source, "synthetic");
  assert.deepEqual(rows.map((row) => row.account_id), ["bank", "card", "bank"]);
  const prompt = assistantReportPrompt("Compare Uber Eats and other restaurants as a pie chart");
  const view = parseViewPrompt(prompt, defaultView("CAD", 0));
  assert.equal(view.chart, "pie");
  assert.equal(view.compare, "other restaurants");
  assert.deepEqual(analyzeView(rows, view).spending.map((s) => s.amount), ["44.00", "21.00"]);
  const usd = parseViewPrompt(assistantReportPrompt("Uber Eats vs other restaurants in USD"), view);
  assert.equal(analyzeView(rows, usd).sankey.spending_total, 17);
  await assert.rejects(cashReportRows({ ...source, async listAccounts() { throw new Error("offline"); } }, "synthetic"), /offline/);
});

test("bank management opens the account section without credentials and never labels a revoked bank current", () => {
  assert.equal(manageBanksUrl(), "https://woneyai.vercel.app/account#connections");
  assert.equal(manageBanksUrl("https://woneyai.vercel.app/connect/"), manageBanksUrl());
  assert.throws(() => manageBanksUrl("javascript:alert(1)"));
  const now = new Date().toISOString();
  assert.equal(bankSyncLabel("active", now), syncedAt(now));
  assert.match(bankSyncLabel("disconnected", now), /^Disconnected/);
  assert.doesNotMatch(bankSyncLabel("disconnected", now), /Updated/);
  assert.match(bankSyncLabel("reauth", now), /^Sign in again/);
  assert.match(bankSyncLabel("pending", null), /^Sync pending/);
  assert.match(bankSyncLabel("error", now), /^Sync failed/);
});

test("a household with only a Flinks link can open bank management", () => {
  for (const status of ["pending", "active", "reauth", "error"]) {
    assert.ok(canManageBank({ provider: "flinks", status }));
  }
  assert.equal(canManageBank({ provider: "flinks", status: "disconnected" }), false);
  assert.equal(canManageBank({ provider: "demo", status: "active" }), false);
  assert.ok(canManageBank({ provider: "plaid", status: "active" }));
});

test("saved and live suggestions have distinct consent and history labels", () => {
  const mode = { available: true, enabled: true, provider: "presets" };
  assert.equal(aiProviderName(mode), "Saved GPT suggestions");
  assert.match(aiDisclosure(mode), /No data goes to an external model/);
  for (const [provider, name] of [["openai", "OpenAI"], ["anthropic", "Anthropic"]]) {
    assert.ok(aiDisclosure({ ...mode, provider }).includes(name));
  }
  assert.equal(suggestionLabel("preset"), "Saved suggestion");
  assert.equal(suggestionLabel("model"), "AI suggestion");
  const answer = "Cash flow\n\nCAD 25.00";
  const content = answer + "\n\nReview purchases.";
  const reply = { id: "a", role: "assistant", content, tool_name: "preset_suggestion" };
  assert.deepEqual(splitReply(reply), { answer, tip: "Review purchases.", label: "Saved suggestion" });
  assert.equal(splitReply({ ...reply, tool_name: "ai_suggestion" }).label, "AI suggestion");
  assert.deepEqual(splitReply({ ...reply, tool_name: null }), { answer: content });
  assert.deepEqual(splitReply({ ...reply, role: "user" }), { answer: content });
});

test("chart attribution follows a prompted view through navigation and clears on manual edits", () => {
  const source = recordViewSource(defaultView("", 0), "chart", true);
  const report = normalizePrompt(source, { ...source, currency: "CAD" });
  assert.equal(viewSourceText(report), "Saved GPT suggestion for this chart.");
  assert.equal(viewSourceText({ ...report, chart: "list" }), undefined);
  assert.equal(viewSourceText(normalizePrompt(source, { ...source, chart: "list" })), "View set locally.");
  assert.equal(viewSourceText(recordViewSource(defaultView(), "group")), "AI chose the grouping.");
  assert.equal(viewSourceText(recordViewSource(defaultView(), "fallback")), "Suggestion unavailable. View set locally.");
  assert.deepEqual(JSON.parse(JSON.stringify(report)), defaultView("CAD", 0));
});
