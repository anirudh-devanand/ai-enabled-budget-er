import { expect, test } from "@playwright/test";
import {
  analyzeView,
  assistantReportPrompt,
  defaultView,
  documentTransactions,
  interpretView,
  merchantLabel,
  parseViewPrompt,
  sankeyLayout,
  suggestedCategory,
  WoneyClient,
  viewSourceText,
  type DocumentPreview,
  type TransactionResponse,
} from "../packages/api-client/src";

const now = new Date(2024, 2, 31, 12);
const all = defaultView("CAD", 0, now);
const query = (text: string, labels: string[] = []) => parseViewPrompt(text, all, labels, now);

function row(
  id: string,
  description: string,
  amount: string,
  date = "2024-03-30",
  currency = "CAD",
): TransactionResponse {
  return {
    id,
    date,
    amount,
    currency,
    account_id: "sample",
    raw_description: description,
    display_name: description,
    merchant_name: null,
    category_name: null,
    category_id: null,
    needs_review: true,
  };
}

const activity = [
  row("eats", "UBER *EATS 8891", "-12.20"),
  row("delivery", "Uber Canada Eats", "-8.10"),
  row("bistro", "Harbour Bistro", "-7.50", "2024-03-29"),
  row("ride", "UBER *TRIP 1221", "-9.00"),
  row("lyft", "LYFT RIDE", "-2.00", "2024-02-29"),
  row("amzn", "AMZN MKTP CA", "-5.51"),
  row("market", "AMZNMktp", "-3.20"),
  row("shop", "Amazon.ca", "-4.00"),
  row("pay", "PAYROLL", "100.00"),
  row("foreign", "UBER *EATS", "-900.00", "2024-03-30", "USD"),
];

test("Uber Eats compares against other restaurants without counting delivery twice or including rides", () => {
  const spec = query("Compare Uber Eats vs other restaurants");
  expect(query("Compare Uber Eats and other restaurants")).toEqual(spec);
  expect(query('Compare Amazon and "Books and stationery"')).toMatchObject({
    query: "Amazon", compare: "Books and stationery",
  });
  expect(query('"Cafe and Bar" vs "Other meals"')).toMatchObject({
    query: "Cafe and Bar", compare: "Other meals", chart: "bar",
  });
  const result = analyzeView(activity, spec);
  expect(result.spending).toEqual([
    { name: spec.query, amount: "20.30", currency: "CAD" },
    { name: spec.compare, amount: "7.50", currency: "CAD" },
  ]);
  expect(result.sankey.spending_total).toBe(27.8);
  const others = analyzeView(activity, query("restaurants excluding Uber Eats"));
  expect(others.items.map((n) => n.id)).toEqual(["bistro"]);
  expect(analyzeView(activity, query("Uber rides")).items.map((n) => n.id)).toEqual(["ride"]);
  expect(analyzeView(activity, query("rideshare")).items.map((n) => n.id)).toEqual(["ride", "lyft"]);
});

test("Amazon aliases combine in merchant totals and remain separate from rides", () => {
  const result = analyzeView(activity, query("Amazon by merchant"));
  expect(result.spending).toEqual([{ name: "Amazon", currency: "CAD", amount: "12.71" }]);
  expect(result.items.map(merchantLabel)).toEqual(["Amazon", "Amazon", "Amazon"]);
  expect(result.items.map(suggestedCategory)).toEqual(["Shopping", "Shopping", "Shopping"]);
  const compare = analyzeView(activity, query("Amazon vs Uber rides"));
  expect(compare.spending.map((n) => n.amount)).toEqual(["12.71", "9.00"]);
  expect(compare.items.map((n) => n.id)).not.toContain("eats");
});

test("calendar filters handle leap days, Monday weeks, year changes, ranges and weekends", () => {
  expect(defaultView("CAD", 30, now)).toMatchObject({ from: "2024-03-02", to: "2024-03-31" });
  expect(query("last month")).toMatchObject({ from: "2024-02-01", to: "2024-02-29" });
  expect(query("this week")).toMatchObject({ from: "2024-03-25", to: "2024-03-31" });
  expect(query("previous quarter")).toMatchObject({ from: "2023-10-01", to: "2023-12-31" });
  expect(query("February 2024")).toMatchObject({ from: "2024-02-01", to: "2024-02-29" });
  expect(query("past 2 weeks")).toMatchObject({ from: "2024-03-18", to: "2024-03-31" });
  const range = query("weekdays from 2024-02-29 to 2024-03-30 oldest first");
  expect(analyzeView(activity, range).items.map((n) => n.id)).toEqual(["lyft", "bistro"]);
  expect(analyzeView(activity, query("weekend spending over $10")).items.map((n) => n.id)).toEqual([
    "eats",
  ]);
  expect(() => query("2024-02-30")).toThrow(/calendar/i);
  expect(() => query("from 2024-03-31 to 2024-03-01")).toThrow(/start date/i);
});

test("posting dates never imply purchase times", () => {
  for (const text of ["yesterday morning", "after 6 pm", "by hour", "after 18:30"]) {
    expect(() => query(text)).toThrow(/dates only/i);
  }
  const rows = documentTransactions({
    format: "csv",
    preview_id: "fixture",
    totals: [],
    issues: [],
    skipped: 0,
    can_import: true,
    reconciliation: "unavailable",
    rows: [
      {
        id: "r",
        description: "Harbour Bistro",
        date: "2024-03-30",
        amount: "-4.25",
        currency: "CAD",
        duplicate: false,
        already_imported: false,
        source: "sample",
      },
    ],
  } satisfies DocumentPreview);
  expect(analyzeView(rows, query("yesterday by weekday")).spending).toEqual([
    { name: "Sat", amount: "4.25", currency: "CAD" },
  ]);
});

test("custom names support accents, quotes and explicit chart overrides", () => {
  const labels = ["Pet care", "Pet care supplies", "Caf\u00e9 club"];
  const filter = query("Pet care supplies vs Cafe club", labels);
  expect(filter).toMatchObject({ query: "Pet care supplies", compare: "Caf\u00e9 club" });
  const rows = [
    { ...row("supplies", "Retail", "-6.80"), category_name: "Pet care supplies" },
    { ...row("cafe", "Local", "-2.40"), category_name: "Caf\u00e9 club" },
  ];
  expect(analyzeView(rows, filter).spending.map((r) => r.amount)).toEqual(["6.80", "2.40"]);
  const literal = interpretView('spending on "Pie Studio"', all, labels, now);
  expect(literal.view.query.toLowerCase()).toBe("pie studio");
  expect(literal.explicitChart).toBe(false);
  expect(literal.view.chart).toBe(all.chart);
  expect(query('line chart for "Pie Studio" by month')).toMatchObject({ chart: "line", group: "month" });
});

test("mixed currencies can be listed but have no shared chart or cash total", () => {
  const mixed = analyzeView(activity, defaultView("", 0, now));
  expect(mixed.items).toHaveLength(activity.length);
  expect(mixed.spending).toEqual([]);
  expect(mixed.income).toEqual([]);
  expect(mixed.flow).toEqual([]);
  expect(mixed.sankey.nodes).toEqual([]);
  expect(mixed.sankey.links).toEqual([]);
  const usd = analyzeView(activity, query("cash flow USD"));
  expect(usd.sankey).toMatchObject({ currency: "USD", income_total: 0, spending_total: 900, net: -900 });
  expect(usd.sankey.nodes).toContainEqual(expect.objectContaining({ kind: "deficit", value: 900 }));
});

test("Sankey links, daily flow and cent totals agree after filtering", () => {
  const spec = query("cash flow Sankey this month by merchant");
  expect(spec).toMatchObject({ chart: "sankey", group: "merchant", direction: "all" });
  const { sankey, flow } = analyzeView(activity, spec);
  expect(sankey).toMatchObject({ days: 31, income_total: 100, spending_total: 49.51, net: 50.49 });
  expect(flow.map((n) => n.net)).toEqual(["-7.50", "57.99"]);
  expect(sankey.nodes).toContainEqual(expect.objectContaining({ kind: "surplus", value: 50.49 }));
  const hub = sankey.nodes.find((n) => n.kind === "hub")!;
  for (const key of ["target", "source"] as const) {
    const cents = sankey.links.filter((n) => n[key] === hub.id).map((n) => Math.round(n.value * 100));
    expect(cents.reduce((a, b) => a + b, 0)).toBe(10000);
  }
  expect(sankeyLayout(sankey).hub.height).toBeGreaterThan(0);
});

const originalFetch = globalThis.fetch;
test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("opted-in chart hints contain only intent tags and preserve explicit controls", async () => {
  const client = new WoneyClient("http://127.0.0.1");
  const sent: unknown[] = [];
  globalThis.fetch = async (input, init) => {
    sent.push({ url: String(input), method: init?.method, body: JSON.parse(String(init?.body)) });
    return Response.json({ chart: "pie", group: "month" });
  };
  const text = 'spending on "Private Cafe" by merchant over $729.45 in USD';
  const local = await client.promptView(text, all, ["Private Cafe"]);
  expect(local).toMatchObject({ chart: "bar", group: "merchant", min: "729.46", currency: "USD" });
  expect(viewSourceText(local)).toBe("View set locally.");
  await client.promptView("line chart spending by category", all, [], true);
  expect(sent).toEqual([]);
  const assisted = await client.promptView(text, all, ["Private Cafe"], true);
  expect(assisted).toEqual({ ...local, chart: "pie" });
  expect(viewSourceText(assisted)).toBe("AI chose the chart.");
  expect(sent).toEqual([
    {
      url: "http://127.0.0.1/v1/assistant/view",
      method: "POST",
      body: { intent: ["merchant", "spending"] },
    },
  ]);
  const manual = await client.promptView("bar chart of income", all, [], true);
  expect(manual).toMatchObject({ chart: "bar", group: "month" });
  expect(viewSourceText(manual)).toBe("AI chose the grouping.");
  globalThis.fetch = async () => Response.json({ chart: "bar", group: "month", source: "preset" });
  const preset = await client.promptView(text, all, ["Private Cafe"], true);
  expect(viewSourceText(preset)).toBe("Saved GPT suggestion for this chart.");
});

test("offline, invalid and unavailable suggestions preserve the local view", async () => {
  const client = new WoneyClient("http://127.0.0.1");
  const text = "income trend";
  const expected = parseViewPrompt(text, all);
  for (const reply of [{ chart: null, group: null }, { chart: "untrusted", group: "unknown" }, null]) {
    globalThis.fetch = async () => {
      if (!reply) throw new TypeError("offline");
      return Response.json(reply);
    };
    const fallback = await client.promptView(text, all, [], true);
    expect(fallback).toEqual(expected);
    expect(viewSourceText(fallback)).toBe("Suggestion unavailable. View set locally.");
  }
});

test("pagination keeps every filter and advances by the number actually returned", async () => {
  const client = new WoneyClient("http://127.0.0.1");
  const requests: URL[] = [];
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    requests.push(url);
    const start = Number(url.searchParams.get("offset"));
    return Response.json({ total: activity.length, items: activity.slice(start, start + 4) });
  };
  const rows = await client.listAllTransactions("home", {
    dateFrom: "2024-02-01",
    dateTo: "2024-03-31",
    needsReview: true,
  });
  expect(rows).toEqual(activity);
  expect(requests.map((url) => url.searchParams.get("offset"))).toEqual(["0", "4", "8"]);
  for (const url of requests) {
    expect(url.pathname).toBe("/v1/connections/transactions");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      household_id: "home",
      limit: "200",
      date_from: "2024-02-01",
      date_to: "2024-03-31",
      needs_review: "true",
    });
  }
});

test("duplicate, changing, incomplete and malformed pages never become financial totals", async () => {
  const client = new WoneyClient("http://127.0.0.1");
  for (const last of [
    { total: 2, items: [activity[0]] },
    { total: 3, items: [activity[1]] },
    { total: 2, items: [] },
    { items: [activity[1]] },
  ]) {
    let count = 0;
    globalThis.fetch = async () => Response.json(count++ ? last : { total: 2, items: [activity[0]] });
    await expect(client.listAllTransactions("home")).rejects.toThrow();
  }
  globalThis.fetch = async () => Response.json({ items: [] });
  await expect(client.listAllTransactions("home")).rejects.toThrow();
});

test("strict dates and amounts respect the boundary while inclusive phrases keep it", () => {
  const rows = [row("boundary", "Cafe", "-10.00", "2024-03-20")];
  expect(analyzeView(rows, query("over $10")).items).toHaveLength(0);
  expect(analyzeView(rows, query("under $10")).items).toHaveLength(0);
  expect(analyzeView(rows, query("at least $10 and at most $10")).items).toHaveLength(1);
  expect(analyzeView(rows, query("before 2024-03-20")).items).toHaveLength(0);
  expect(analyzeView(rows, query("after 2024-03-20")).items).toHaveLength(0);
  expect(analyzeView(rows, query("since 2024-03-20")).items).toHaveLength(1);
});

test("Assistant opens transaction lists and distinguishes Amazon totals from Prime", () => {
  const rows = [row("shop", "AMZN MKTP", "-75.85"), row("subscription", "AMZN.CA PRIME", "-11.99")];
  const command = "Show me a list of Amazon transactions this month";
  const list = query(assistantReportPrompt(command)!);
  expect(list).toMatchObject({ chart: "list", query: "Amazon" });
  expect(analyzeView(rows, list).sankey.spending_total).toBe(87.84);
  const prime = query("Show Amazon Prime purchases as a list");
  expect(analyzeView(rows, prime).items.map((r) => r.id)).toEqual(["subscription"]);
  expect(assistantReportPrompt("List my goals")).toBeUndefined();
  expect(analyzeView(rows, query("List my transactions")).items).toHaveLength(2);
  expect(analyzeView(rows, query("Show me a list of Trxche De41 transactions this month")).items).toHaveLength(0);
});
