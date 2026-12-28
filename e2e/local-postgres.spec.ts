import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Only an explicitly selected transient API may receive synthetic records.
test("local registration, MFA, handoff, demo sync, goals, reports and sign out", async ({ page }) => {
  test.skip(process.env.WONEY_LOCAL_TEST_DB !== "ephemeral");
  test.setTimeout(260000);
  const api = "http://127.0.0.1:18127";
  await page.route("**/*", (route) => {
    const origin = new URL(route.request().url()).origin;
    return [api, "http://127.0.0.1:3197"].includes(origin) ? route.continue() : route.abort();
  });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.name));
  page.on("response", (response) => {
    if (response.status() >= 400) console.log(response.status(), new URL(response.url()).pathname);
  });
  await page.goto("/connect?tab=demo");
  await page.waitForURL("**/login");
  await page.getByRole("link", { name: "Create account" }).click();
  await page.locator("#name").fill("Maple Tester");
  await page.locator("#email").fill("sample-" + randomUUID() + "@example.com");
  await page.locator("#password").fill(randomUUID() + "Z9!");
  await page.getByRole("button", { name: "Create account" }).click();
  await page.waitForURL("**/login/mfa", { timeout: 20000 });
  const code = await page.locator(".auth-card .mono").textContent();
  if (!code || !/^\d{6}$/.test(code)) throw new Error("Isolated test API must use development MFA");
  for (let i = 0; i < code.length; i++) await page.locator(".otp-digit").nth(i).fill(code[i]);
  await page.waitForURL("**/connect?tab=demo", { timeout: 20000 });
  await page.getByRole("button", { name: "Load demo data" }).click();
  await page.waitForURL("**/dashboard", { timeout: 60000 });
  await expect(page.getByText("Recent activity")).toBeVisible();
  await expect(page.locator(".book-row").first()).toBeVisible();
  if (process.env.WONEY_QA_PREVIEW) {
    await expect(page.locator(".monthly-summary dd").first()).toBeVisible();
    await page.setViewportSize({ width: 1340, height: 920 });
    await page.mouse.move(2, 2);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(process.env.WONEY_QA_PREVIEW, "overview.png") });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(process.env.WONEY_QA_PREVIEW, "overview-narrow.png") });
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  const capture = async (name: string) => {
    if (!process.env.WONEY_QA_PREVIEW) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({
      path: join(process.env.WONEY_QA_PREVIEW, name + ".png"),
      animations: "disabled",
    });
  };
  await page.getByRole("link", { name: "Sankey diagram" }).click();
  const diagram = page.getByRole("figure", { name: "Cash flow diagram" });
  await expect(diagram).toBeVisible();
  if (process.env.WONEY_QA_PREVIEW) {
    await diagram.scrollIntoViewIfNeeded();
    await capture("sankey");
    await page.setViewportSize({ width: 390, height: 844 });
    await diagram.scrollIntoViewIfNeeded();
    await capture("sankey-narrow");
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  await page.goto("/connect?tab=csv");
  await page.getByLabel("Institution", { exact: true }).fill("Example Credit Union");
  await page.getByLabel("Account name", { exact: true }).fill("Travel statement");
  await page.getByLabel("Statement currency").selectOption("USD");
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  await page.getByLabel("Statement file").setInputFiles({
    name: "travel.csv",
    mimeType: "text/csv",
    buffer: Buffer.from("Date,Description,Amount\n" + yesterday + ",STARBUCKS COFFEE,-18.57\n"),
  });
  await page.getByRole("button", { name: "Preview statement" }).click();
  await expect(page.getByText("1 of 1 selected")).toBeVisible();
  await page.getByRole("button", { name: "Import statement" }).click();
  await page.waitForURL("**/dashboard");
  const statement = page.getByRole("link", { name: /Travel statement/ });
  await expect(statement).toContainText("Activity only");
  await expect(page.locator(".ledger")).not.toContainText("USD");
  await statement.click();
  await expect(page.locator(".hero-balance")).toContainText("Activity only");
  await page.getByLabel("Nickname").fill("Travel record");
  await page.getByLabel("Nickname").press("Enter");
  await expect(page.getByRole("heading", { name: "Travel record" })).toBeVisible();
  await page.goto("/assistant");
  const question = page.getByRole("textbox", { name: "Your question" });
  await question.fill("How much did I spend in USD in the last 30 days?");
  await question.press("Enter");
  await expect(page.getByRole("log")).toContainText("18.57");
  await page.reload();
  await expect(page.getByRole("log")).toContainText("18.57");
  await capture("assistant");
  await page.goto("/budgets");
  await page.getByLabel("Budget currency").selectOption("USD");
  await page.getByRole("button", { name: "Sankey builder" }).click();
  const blank = page.getByRole("dialog", { name: "Budget builder" });
  await blank.getByLabel("Amount in USD").fill("150");
  await blank.getByRole("button", { name: "Start allocating" }).click();
  await blank.getByLabel("Spending category").selectOption({ index: 1 });
  await blank.getByLabel("Allocation label").fill("Weekends");
  await blank.getByLabel("Amount in USD").fill("125.01");
  await blank.getByRole("button", { name: "Add to budget" }).click();
  await blank.getByRole("button", { name: "Save budget" }).click();
  await expect(page.locator(".app-page .list-card")).toContainText("Weekends");
  await expect(page.locator(".plan-total")).toContainText("24.99 unassigned");
  await page.getByRole("button", { name: "Propose from history" }).click();
  await expect(page.locator(".app-page .list-card")).toContainText("USD");
  await page.goto("/goals");
  await page.locator("#gname").fill("Coast trip");
  await page.locator("#gtarget").fill("2025");
  await page.locator("#gcurrency").selectOption("USD");
  await page.getByRole("button", { name: "Create goal", exact: true }).click();
  await expect(page.locator(".goal-card").first()).toContainText("USD");
  await capture("goals");
  await page.goto("/insights");
  await expect(page.locator(".insight-summary")).toContainText("CAD");
  await capture("insights");
  await page.getByLabel("Report currency").selectOption("USD");
  await expect(page.locator(".insight-summary")).toContainText("USD");
  await expect(page.locator(".insight-stat").nth(1)).toContainText("18.57");
  await page.getByRole("button", { name: "Sankey", exact: true }).click();
  await expect(diagram.getByRole("button", { name: /Deficit/ })).toContainText("18.57");
  await expect(diagram).not.toContainText("CAD");
  // Statement-only analysis is separate from chat history and household imports.
  const paper = await page.context().newPage();
  await paper.setContent(
    '<pre style="font:14px monospace">Checking statement\nDate Description Amount\n' +
      yesterday +
      " UBER EATS -37.00\n" +
      yesterday +
      " ELM RESTAURANT -82.00\n" +
      yesterday +
      " AMZN MKTP -56.00\n" +
      yesterday +
      " UBER TRIP -41.00</pre>",
  );
  const statementPdf = {
    name: "synthetic.pdf",
    mimeType: "application/pdf",
    buffer: await paper.pdf({ format: "Letter" }),
  };
  await paper.close();
  await page.goto("/assistant");
  await page.getByLabel("Attach statement").setInputFiles(statementPdf);
  const report = page.getByRole("region", { name: "Interactive report" });
  await expect(report).toContainText("4 rows", { timeout: 30000 });
  await question.fill("Uber Eats vs other restaurants as a pie chart");
  await question.press("Enter");
  await expect(report.locator(".wheel")).toContainText("119.00");
  await expect(report.locator(".measure").filter({ hasText: "Uber Eats" })).toBeVisible();
  await report.scrollIntoViewIfNeeded();
  await capture("comparison");
  await page.setViewportSize({ width: 390, height: 850 });
  await report.locator(".wheel").scrollIntoViewIfNeeded();
  await capture("comparison-narrow");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.getByRole("button", { name: "Remove statement" }).click();
  await expect(page.getByRole("log")).toContainText("18.57");
  await page.getByRole("button", { name: /New chat/ }).click();
  await expect(page.getByRole("log")).toHaveCount(0);
  await page.getByRole("button", { name: "History", exact: true }).click();
  await page.locator(".chat-items>button").first().click();
  await expect(page.getByRole("log")).toContainText("18.57");
  await page.getByRole("link", { name: "Account", exact: true }).click();
  const toggle = page.getByRole("switch", { name: "AI assistance" });
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-checked", "true");
  await toggle.click();
  await page.reload();
  await expect(toggle).toBeEnabled();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  await page.goto("/connect?tab=flinks");
  await expect(page.getByText(/Flinks is unavailable/)).toBeVisible();
  await page.getByRole("button", { name: "Plaid", exact: true }).click();
  await expect(page.getByText(/Plaid is unavailable/)).toBeVisible();
  await page.getByRole("button", { name: "Upload documents", exact: true }).first().click();
  const review = async () => {
    await page.getByLabel("Account name", { exact: true }).fill("Test chequing");
    await page.getByLabel("Statement file").setInputFiles(statementPdf);
    await page.getByRole("button", { name: "Preview statement" }).click();
  };
  await review();
  await expect(page.getByText("4 of 4 selected")).toBeVisible({ timeout: 30000 });
  await page.getByRole("checkbox", { name: /TRIP/i }).uncheck();
  await expect(page.getByText("3 of 4 selected")).toBeVisible();
  await capture("upload");
  await page.getByRole("button", { name: "Import statement" }).click();
  await page.waitForURL("**/dashboard");
  await page.goto("/connect?tab=documents");
  await review();
  await expect(page.getByText("1 of 4 selected")).toBeVisible({ timeout: 30000 });
  await expect(page.getByRole("checkbox", { name: /AMZN/i })).toBeDisabled();
  await page.goto("/transactions");
  await page.getByLabel("Describe this view").fill("Amazon as a list");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await expect(page.locator(".txn-row")).toContainText(["56.00"]);
  await page.getByRole("button", { name: "Edit type" }).first().click();
  await page.getByRole("button", { name: "Suggest category" }).click();
  await expect(page.locator(".correction [role=status]")).toBeVisible();
  await page.locator(".correction select").selectOption("new");
  await page.getByLabel("New category").fill("Studio purchases");
  await page.locator(".correction").getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".txn-row").first()).toContainText("Studio purchases");
  await page.goto("/plan");
  await page.getByLabel("Target category").selectOption({ label: "Studio purchases" });
  await page.getByLabel("Monthly target").fill("100");
  await page.getByRole("button", { name: "Set target" }).click();
  await expect(page.locator(".txn-row").filter({ hasText: "Studio purchases" })).toContainText("44.00");
  await capture("plan-narrow");
  await page.setViewportSize({ width: 1280, height: 900 });
  await capture("plan");
  await page.getByRole("button", { name: "Sankey builder" }).click();
  const builder = page.getByRole("dialog", { name: "Budget builder" });
  await builder.getByRole("button", { name: "Split", exact: true }).click();
  await builder.getByLabel("Allocation label").fill("Materials");
  await builder.getByLabel("Amount in CAD").fill("20.01");
  await builder.getByRole("button", { name: "Split allocation" }).click();
  await builder.getByRole("button", { name: "Save budget" }).click();
  await expect(page.getByText("Monthly budget saved.")).toBeVisible();
  await page.reload();
  const targetRow = page.locator(".txn-row").filter({ hasText: "Studio purchases" });
  await expect(targetRow).toContainText("44.00");
  await expect(targetRow).toContainText("Materials");
  await page.getByRole("button", { name: "Sankey builder" }).click();
  await expect(builder.getByRole("button", { name: /Edit Materials/ })).toContainText("20.01");
  await builder.getByRole("button", { name: /Edit Studio purchases/ }).click();
  await expect(builder.getByLabel("Amount in CAD")).toHaveValue("79.99");
  await page.keyboard.press("Escape");
  await expect(builder).toHaveCount(0);
  await page.goto("/insights");
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  await page
    .getByRole("combobox", { name: "Account", exact: true })
    .selectOption({ label: "Test chequing" });
  await page.getByLabel("Merchant or category").fill("Uber Eats");
  await page.getByLabel("Compare with").fill("Other restaurants");
  await page.getByRole("button", { name: "Bar", exact: true }).click();
  await expect(page.locator(".measure").filter({ hasText: "Uber Eats" })).toContainText("37.00");
  await page.getByRole("button", { name: "Pie", exact: true }).click();
  await expect(page.locator(".wheel").first()).toBeVisible();
  await page
    .getByRole("button", { name: /Filters/ })
    .first()
    .click();
  await page.evaluate(() => window.scrollTo(0, 0));
  await capture("manual");
  await page.getByRole("button", { name: "Sign out", exact: true }).first().click();
  await page.waitForURL("**/login");
  expect(errors).toEqual([]);
});
