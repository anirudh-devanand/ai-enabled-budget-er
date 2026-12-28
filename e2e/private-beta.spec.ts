import { expect, test, type Page } from "@playwright/test";

const household = "00000000-0000-4000-8000-000000000001";
const preview = "a".repeat(64);
const purchases = [
  ["DIRECT DEPOSIT PAYROLL", "2180.50"], ["FARM BOY", "-64.21"], ["PRESTO", "-20.00"],
  ["UBER EATS", "-27.80"], ["AMAZON.CA", "-44.36"], ["MAPLE RESTAURANT", "-52.31"],
  ["UBER TRIP", "-14.25"], ["ROGERS COMMUNICATIONS", "-65.00"], ["UBER EATS", "-19.20"],
  ["INDIGO BOOKS", "-18.77"],
].map(([description, amount], i) => ({
  id: "row-" + i, date: "2026-11-" + (10 + i), description, amount, currency: "CAD",
  source: "Sample chequing", duplicate: i === 1, already_imported: i === 2,
}));

async function beta(page: Page, baseURL: string) {
  const state = {
    enabled: false, available: true, failure: "",
    writes: [] as { path: string; body: unknown }[],
    blocked: [] as string[],
    errors: [] as string[],
  };
  const conversation = { id: "chat", household_id: household, title: "November deliveries" };
  let created = false;
  page.on("pageerror", error => state.errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem("woney.session", "1"));
  await page.route("**/*", async route => {
    const req = route.request();
    const { origin, pathname } = new URL(req.url());
    if (origin === baseURL) return route.continue();
    if (origin !== "http://127.0.0.1:18127") {
      state.blocked.push(origin);
      return route.abort();
    }
    const respond = (json: unknown, status = 200) => route.fulfill({ json, status });
    const write = req.method() !== "GET";
    if (write) state.writes.push({ path: pathname, body: req.postDataJSON() });
    switch (pathname) {
      case "/healthz":
        return respond({ private_beta: true, statements_enabled: false, plaid_mode: "disabled", flinks_mode: "disabled" });
      case "/v1/users/me":
        return respond({ id: "owner", display_name: "Maple", email: "maple@example.test", mfa_enabled: true });
      case "/v1/households/": return respond([{ id: household, name: "Maple household" }]);
      case "/v1/connections/": return write ? respond({ id: "sample", household_id: household }, 201) : respond([]);
      case "/v1/connections/accounts":
      case "/v1/categories/":
      case "/v1/goals/": return respond([]);
      case "/v1/categories/icons": return respond({ icons: [], colors: [] });
      case "/v1/connections/holdings":
      case "/v1/connections/transactions": return respond({ items: [], total: 0 });
      case "/v1/connections/import/sample/preview":
        return respond({
          preview_id: preview, rows: purchases, skipped: 0, issues: [], reconciliation: "unavailable",
          can_import: req.postDataJSON().purpose === "import",
        });
      case "/v1/connections/import/sample/confirm":
        return respond({ connection: { id: "sample" }, imported_transactions: req.postDataJSON().selected_ids.length });
      case "/v1/assistant/settings":
        if (write) state.enabled = req.postDataJSON().enabled;
        return respond({
          enabled: state.enabled, available: state.available, provider: state.available ? "openai" : null, generated_chat: true,
        });
      case "/v1/assistant/conversations":
        if (!write) return respond(created ? [conversation] : []);
        created = true;
        return respond(conversation, 201);
      case "/v1/assistant/conversations/chat/messages":
        if (!write) return respond([]);
        if (state.failure) return respond({ detail: { code: state.failure } }, state.failure === "AI_UNAVAILABLE" ? 503 : 429);
        return respond({
          id: "reply", role: "assistant", tool_name: "ai_answer",
          content: "Your two Uber Eats purchases in November came to CAD 47.00.",
        });
      default: return respond({}, 404);
    }
  });
  return state;
}

test("private beta redirects a bank deep link to synthetic Canadian activity", async ({ page, baseURL }) => {
  const state = await beta(page, baseURL!);
  await page.goto("/connect?tab=plaid");
  await expect(page.getByRole("heading", { name: "Add activity" })).toBeVisible();
  const methods = page.getByRole("group", { name: "Connection method" });
  await expect(methods.getByRole("button")).toHaveText(["Sample bank", "Sample statement"]);
  await expect(methods.getByRole("button", { name: "Sample bank" })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText(/Plaid|Flinks|SnapTrade/i)).toHaveCount(0);
  await page.getByRole("button", { name: "Load demo data" }).click();
  await expect(page).toHaveURL("/dashboard");
  expect(state.writes).toEqual([{ path: "/v1/connections/", body: { household_id: household, login_id: "demo-seed:scotia:180" } }]);
  expect(state.blocked).toEqual([]);
  expect(state.errors).toEqual([]);
});

test("sample statement imports only selected rows and keeps personal uploads paused", async ({ page, baseURL }) => {
  const state = await beta(page, baseURL!);
  await page.setViewportSize({ width: 375, height: 830 });
  await page.goto("/connect?tab=flinks");
  await expect(page.getByRole("button", { name: "Load demo data" })).toBeVisible();
  await page.getByRole("button", { name: "Sample statement" }).click();
  await expect(page.getByText(/Personal PDF and CSV uploads are paused/)).toBeVisible();
  await expect(page.locator('input[type="file"]')).toBeHidden();
  await page.getByRole("button", { name: "Preview statement" }).click();
  const group = page.getByRole("group", { name: "Transactions to import" });
  await expect(group.getByRole("checkbox")).toHaveCount(10);
  await expect(page.getByText("8 of 10 selected")).toBeVisible();
  await expect(group.getByRole("checkbox", { name: /FARM BOY/ })).not.toBeChecked();
  await expect(group.getByRole("checkbox", { name: /PRESTO/ })).toBeDisabled();
  await group.getByRole("checkbox", { name: /AMAZON/ }).uncheck();
  await expect(page.getByText("7 of 10 selected")).toBeVisible();
  await page.getByRole("button", { name: "Import statement" }).click();
  await expect(page).toHaveURL("/dashboard");
  expect(state.writes).toEqual([
    { path: "/v1/connections/import/sample/preview", body: { household_id: household, purpose: "import" } },
    { path: "/v1/connections/import/sample/confirm", body: {
      household_id: household, preview_id: preview, selected_ids: [0, 3, 5, 6, 7, 8, 9].map(n => "row-" + n),
    } },
  ]);
  expect(state.blocked).toEqual([]);
  expect(state.errors).toEqual([]);
});

const question = "How much did I spend on Uber Eats in November?";

test("with AI off, chat stays off and the sample report stays out of chat and imports", async ({ page, baseURL }) => {
  const state = await beta(page, baseURL!);
  await page.goto("/assistant");
  await expect(page.getByRole("link", { name: "AI settings" })).toBeVisible();
  const draft = page.getByRole("textbox", { name: "Your question" });
  await draft.fill(question);
  await draft.press("Enter");
  await expect(page.getByRole("alert").filter({ hasText: /Turn on AI assistance/ })).toBeVisible();
  await expect(draft).toHaveValue(question);
  await expect(page.getByRole("log")).toHaveCount(0);
  expect(state.writes).toEqual([]);
  await expect(page.locator('input[type="file"]')).toHaveCount(0);
  await page.getByRole("button", { name: "Sample statement" }).click();
  const report = page.getByRole("region", { name: "Interactive report" });
  await expect(report.getByText(/Temporary preview.*10 rows/)).toBeVisible();
  await draft.fill("Show a pie chart by merchant for all dates");
  await draft.press("Enter");
  await expect(report.getByText("Show a pie chart by merchant for all dates", { exact: true })).toBeVisible();
  await report.getByRole("button", { name: "Remove statement" }).click();
  await expect(report).toHaveCount(0);
  await expect(page.getByRole("log")).toHaveCount(0);
  expect(state.writes).toEqual([
    { path: "/v1/connections/import/sample/preview", body: { household_id: household, purpose: "assistant" } },
  ]);
  expect(state.blocked).toEqual([]);
  expect(state.errors).toEqual([]);
});

test("generated chat requires consent and preserves drafts on 429 and 503 without fabricated answers", async ({ page, baseURL }) => {
  const state = await beta(page, baseURL!);
  await page.setViewportSize({ width: 375, height: 830 });
  await page.goto("/account#ai");
  await expect(page.getByText(/OpenAI writes replies/)).toBeVisible();
  const toggle = page.getByRole("switch", { name: "AI assistance" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  expect(state.writes).toEqual([
    { path: "/v1/assistant/settings", body: { enabled: true, provider: "openai", generated_chat: true } },
  ]);
  await page.goto("/assistant");
  await expect(page.getByRole("link", { name: "OpenAI" })).toBeVisible();
  const draft = page.getByRole("textbox", { name: "Your question" });
  await draft.fill(question);
  for (const [code, text] of [
    ["AI_LIMIT_REACHED", /request limit/],
    ["AI_BUDGET_EXHAUSTED", /shared AI allowance/],
    ["AI_UNAVAILABLE", /verified reply/],
  ] as const) {
    state.failure = code;
    await draft.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: text })).toBeVisible();
    await expect(draft).toHaveValue(question);
    await expect(page.getByRole("log")).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Check for reply|Resend/ })).toHaveCount(0);
  }
  state.failure = "";
  await draft.press("Enter");
  const log = page.getByRole("log");
  await expect(log).toContainText("Your two Uber Eats purchases in November came to CAD 47.00.");
  await expect(log.getByText(question, { exact: true })).toHaveCount(1);
  await expect(log).not.toContainText(/Saved suggestion|AI suggestion/);
  await expect(draft).toBeEmpty();
  expect(state.writes.slice(1)).toEqual([
    { path: "/v1/assistant/conversations", body: { household_id: household } },
    ...Array(4).fill({ path: "/v1/assistant/conversations/chat/messages", body: { message: question } }),
  ]);
  expect(state.blocked).toEqual([]);
  expect(state.errors).toEqual([]);
});
