import { expect, test, type Page } from "@playwright/test";
import { sankeyLayout } from "../packages/api-client/src/sankey";
import type { SankeyNode, SankeyResponse } from "../packages/api-client/src/types";

// Specify fixture amounts in cents so sub-dollar bands and totals are exact.
type Categories = Record<string, number>;
function graph(income: Categories, expenses: Categories, currency = "CAD", days = 30): SankeyResponse {
  const total = (rows: Categories) => Object.values(rows).reduce((a, b) => a + b, 0);
  const incoming = total(income);
  const outgoing = total(expenses);
  const net = incoming - outgoing;
  const groups = (rows: Categories, kind: "income" | "spending"): SankeyNode[] =>
    Object.entries(rows).map(([label, amount], index) => ({
      id: (kind === "income" ? "in:" : "cat:") + index, label, kind, value: amount / 100,
    }));
  const left = groups(income, "income");
  const right = groups(expenses, "spending");
  if (net < 0) left.push({id:"deficit", label:"Deficit", kind:"deficit", value:-net / 100});
  if (net > 0) right.push({id:"surplus", label:"Surplus", kind:"surplus", value:net / 100});
  const hub: SankeyNode = {id:"income", kind:"hub", label:"Cash flow", value:Math.max(incoming, outgoing) / 100};
  return {
    currency, days, income_total:incoming / 100, spending_total:outgoing / 100, net:net / 100,
    nodes: hub.value ? [...left, hub, ...right] : [],
    links: [
      ...left.map(n => ({source:n.id, target:hub.id, value:n.value})),
      ...right.map(n => ({source:hub.id, target:n.id, value:n.value})),
    ],
  };
}

function checkBands(layout: ReturnType<typeof sankeyLayout>, cents: number) {
  for (const bands of [layout.left, layout.right]) {
    expect(bands.reduce((sum, band) => sum + Math.round(band.value * 100), 0)).toBe(cents);
    expect(bands.reduce((sum, band) => sum + band.height, 0)).toBeCloseTo(layout.hub.height, 8);
    let bottom = 0;
    for (const band of bands) {
      expect(band.height).toBeGreaterThan(0);
      expect(band.y).toBeGreaterThanOrEqual(bottom - 1e-8);
      bottom = band.y + band.height;
      expect(bottom).toBeLessThanOrEqual(layout.height + 1e-8);
      expect(band.path).toMatch(/^M .* Z$/);
      expect(band.path).not.toMatch(/NaN|Infinity|undefined/);
    }
  }
}

test("layout conserves both sides and groups the small categories without hiding the balance", () => {
  const many = {Fees:1, Travel:1000, Groceries:3000, Utilities:200, Dining:100};
  const few = {Income:7000, Transfers:3000};
  const surplus = sankeyLayout(graph(few, many), {limit:3});
  checkBands(surplus, 10000);
  expect(surplus.right).toMatchObject([
    {label:"Groceries", value:30}, {kind:"spending", grouped:true, value:13.01},
    {kind:"surplus", value:56.99},
  ]);
  const deficit = sankeyLayout(graph(many, few), {limit:3});
  checkBands(deficit, 10000);
  expect(deficit.left).toMatchObject([
    {label:"Groceries", value:30}, {kind:"income", grouped:true, value:13.01},
    {kind:"deficit", value:56.99},
  ]);
});

test("layout keeps a one-cent ribbon proportional even on a short, narrow canvas", () => {
  const equal = graph({Income:1000000}, {Rent:999999, Fees:1});
  const layout = sankeyLayout(equal, {width:220, height:48, gap:80});
  checkBands(layout, 1000000);
  expect(layout.right).toHaveLength(2);
  expect(layout.right[1].height).toBeCloseTo(layout.hub.height / 1000000, 10);
  expect(() => sankeyLayout({...equal, spending_total:10000.01})).toThrow();
});

test("layout draws no bands for an empty period", () => {
  const layout = sankeyLayout(graph({}, {}));
  expect(layout.left).toEqual([]);
  expect(layout.right).toEqual([]);
  expect(layout.hub.height).toBe(0);
});

async function mockInsights(page: Page) {
  const state = {stale:false, empty:false, requests:[] as string[]};
  await page.route("**/v1/**", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:18127") return route.abort();
    const json = (body: unknown) => route.fulfill({json:body});
    const currency = url.searchParams.get("currency") ?? "CAD";
    const days = Number(url.searchParams.get("days") ?? 30);
    const data = state.empty ? graph({}, {}, currency, days)
      : currency === "USD" ? graph({Income:2000}, {Dining:3345}, currency, days)
      : graph({Income:10000}, days === 90 ? {Housing:6000} : {Groceries:2800}, currency, days);
    const {income_total, spending_total, net} = data;
    switch (url.pathname) {
      case "/v1/connections/accounts": return json([]);
      case "/v1/connections/transactions": return json({items:[],total:0});
      case "/v1/users/me": return json({id:"me", display_name:"Maple", mfa_enabled:true});
      case "/v1/households/": return json([{id:"sample"}]);
      case "/v1/metrics/net-worth": return json({currency, total:"125.00", accounts:[], totals:{[currency]:"125.00"}});
      case "/v1/metrics/period-summary":
        return json({currency, days, income_total:String(income_total), spending_total:String(spending_total), net:String(net)});
      case "/v1/metrics/cash-flow":
        return json(state.empty ? [] : [{date:"2026-04-02", currency, income:String(income_total),
          spending:String(spending_total), net:String(net)}]);
      case "/v1/metrics/income-by-category":
      case "/v1/metrics/spending-by-category": {
        const kind = url.pathname.endsWith("income-by-category") ? "income" : "spending";
        return json(data.nodes.filter(n => n.kind === kind).map(n =>
          ({category_id:n.id, name:n.label, amount:String(n.value), currency})));
      }
      case "/v1/metrics/sankey": {
        const query = url.searchParams;
        state.requests.push([query.get("household_id"), query.get("currency"), query.get("days")].join("/"));
        return json(state.stale ? {...data, currency:"CAD"} : data);
      }
      default: return route.fulfill({json:{}, status:404});
    }
  });
  return state;
}

for (const width of [390, 1360]) {
  test("Insights changes the diagram by period and currency at " + width + "px", async ({page}) => {
    await page.setViewportSize({width, height:844});
    const state = await mockInsights(page);
    await page.goto("/insights");
    const timeline = page.getByRole("button", {name:"Timeline", exact:true});
    const diagram = page.getByRole("figure", {name:"Cash flow diagram"});
    const category = (name: RegExp) => diagram.getByRole("button", {name});
    await expect(timeline).toHaveAttribute("aria-pressed", "true");
    await expect(diagram).toHaveCount(0);
    await page.getByRole("button", {name:"Sankey", exact:true}).press("Enter");
    const groceries = category(/Groceries/);
    await expect(groceries).toBeVisible();
    await groceries.press("Space");
    await expect(groceries).toHaveAttribute("aria-pressed", "true");
    await expect(diagram.locator("figcaption")).toContainText("28% of cash flow");
    await groceries.press("Escape");
    await expect(groceries).toHaveAttribute("aria-pressed", "false");
    expect(state.requests).toContain("sample/CAD/30");
    await page.getByRole("button", {name:"90d", exact:true}).click();
    await expect(category(/Housing/)).toBeVisible();
    await expect(category(/Groceries/)).toHaveCount(0);
    expect(state.requests).toContain("sample/CAD/90");
    await page.getByLabel("Report currency").selectOption("USD");
    await expect(category(/Dining/)).toBeVisible();
    await expect(category(/Housing/)).toHaveCount(0);
    expect(state.requests).toContain("sample/USD/90");
    await expect(category(/Deficit/)).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
    await timeline.click();
    await expect(diagram).toHaveCount(0);
  });
}

test("Insights rejects stale currency, retries the selected scope and clears an empty period", async ({page}) => {
  const state = await mockInsights(page);
  await page.goto("/insights");
  await page.getByRole("button", {name:"Sankey", exact:true}).click();
  const diagram = page.getByRole("figure", {name:"Cash flow diagram"});
  await expect(diagram.getByRole("button", {name:/Surplus/})).toBeVisible();
  state.stale = true;
  await page.getByLabel("Report currency").selectOption("USD");
  const retry = page.getByRole("button", {name:"Retry diagram"});
  await expect(retry).toBeVisible();
  await expect(diagram).toHaveCount(0);
  state.stale = false;
  const before = state.requests.length;
  await retry.click();
  await expect(diagram.getByRole("button", {name:/Dining/})).toBeVisible();
  expect(state.requests.slice(before)).toContain("sample/USD/30");
  state.empty = true;
  await page.getByRole("button", {name:"90d", exact:true}).click();
  await expect(page.getByText(/No cash flow in USD over the last 90 days/i)).toBeVisible();
  await expect(diagram.getByRole("button", {name:/Dining/})).toHaveCount(0);
  expect(state.requests).toContain("sample/USD/90");
});
