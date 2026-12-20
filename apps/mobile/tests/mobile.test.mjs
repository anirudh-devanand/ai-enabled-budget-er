// Node 22.13 or later. No live accounts or device state required.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { connectUrl, dayLabel, flowCurrencies, isInvestment, outdated, syncedAt, validGoalAmount } from "../src/mobile.ts";
import { money, passwordScore } from "../src/theme.ts";

test("bank, brokerage and CSV handoffs use the current domain without account identifiers", () => {
  for (const method of ["plaid", "brokerages", "csv"]) {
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

test("registration feedback includes length, casing and number or symbol", () => {
  assert.equal(passwordScore("long example Phrase").score, 4);
  assert.equal(passwordScore("thelowercase").score, 2);
});
