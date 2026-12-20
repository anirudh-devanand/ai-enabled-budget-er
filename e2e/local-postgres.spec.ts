import { expect, test } from "@playwright/test";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

// Only an explicitly selected transient API may receive synthetic records.
test("local registration, MFA, handoff, demo sync, goals, reports and sign out", async ({ page }) => {
  test.skip(process.env.WONEY_LOCAL_TEST_DB !== "ephemeral");
  test.setTimeout(180000);
  const api = "http://127.0.0.1:18127";
  await page.route("**/*", route => {
    const origin = new URL(route.request().url()).origin;
    return [api,"http://127.0.0.1:3197"].includes(origin) ? route.continue() : route.abort();
  });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.name));
  page.on("response", response => {
    if (response.status() >= 400) console.log(response.status(), new URL(response.url()).pathname);
  });
  await page.goto("/connect?tab=demo");
  await page.waitForURL("**/login");
  await page.getByRole("link",{name:"Create account"}).click();
  await page.locator("#name").fill("Maple Tester");
  await page.locator("#email").fill("sample-" + randomUUID() + "@example.com");
  await page.locator("#password").fill(randomUUID() + "Z9!");
  await page.getByRole("button",{name:"Create account"}).click();
  await page.waitForURL("**/login/mfa",{timeout:20000});
  const code = await page.locator(".auth-card .mono").textContent();
  if (!code || !/^\d{6}$/.test(code)) throw new Error("Isolated test API must use development MFA");
  for (let i = 0; i < code.length; i++) await page.locator(".otp-digit").nth(i).fill(code[i]);
  await page.waitForURL("**/connect?tab=demo",{timeout:20000});
  await page.getByRole("button",{name:"Load demo data"}).click();
  await page.waitForURL("**/dashboard",{timeout:60000});
  await expect(page.getByText("Recent activity")).toBeVisible();
  await expect(page.locator(".book-row").first()).toBeVisible();
  if (process.env.WONEY_QA_PREVIEW) {
    await expect(page.locator(".monthly-summary dd").first()).toBeVisible();
    await page.setViewportSize({width:1340,height:920});
    await page.mouse.move(2, 2);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path:join(process.env.WONEY_QA_PREVIEW,"overview.png")});
    await page.setViewportSize({width:390,height:844});
    await page.screenshot({path:join(process.env.WONEY_QA_PREVIEW,"overview-narrow.png")});
    await page.setViewportSize({width:1280,height:900});
  }
  const capture = async (name: string) => {
    if (!process.env.WONEY_QA_PREVIEW) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({path:join(process.env.WONEY_QA_PREVIEW, name + ".png"), animations:"disabled"});
  };
  await page.getByRole("link", {name:"Sankey diagram"}).click();
  const diagram = page.getByRole("figure", {name:"Cash flow diagram"});
  await expect(diagram).toBeVisible();
  if (process.env.WONEY_QA_PREVIEW) {
    await diagram.scrollIntoViewIfNeeded();
    await capture("sankey");
    await page.setViewportSize({width:390, height:844});
    await diagram.scrollIntoViewIfNeeded();
    await capture("sankey-narrow");
    await page.setViewportSize({width:1280,height:900});
  }
  await page.goto("/connect?tab=csv");
  await page.getByLabel("Institution", {exact:true}).fill("Example Credit Union");
  await page.getByLabel("Account name", {exact:true}).fill("Travel statement");
  await page.getByLabel("Statement currency").selectOption("USD");
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0,10);
  await page.getByLabel("CSV file").setInputFiles({
    name:"travel.csv", mimeType:"text/csv",
    buffer:Buffer.from("Date,Description,Amount\n" + yesterday + ",STARBUCKS COFFEE,-18.57\n"),
  });
  await page.getByRole("button",{name:"Import statement"}).click();
  await page.waitForURL("**/dashboard");
  const statement = page.getByRole("link",{name:/Travel statement/});
  await expect(statement).toContainText("Activity only");
  await expect(page.locator(".ledger")).not.toContainText("USD");
  await statement.click();
  await expect(page.locator(".hero-balance")).toContainText("Activity only");
  await page.getByLabel("Nickname").fill("Travel record");
  await page.getByLabel("Nickname").press("Enter");
  await expect(page.getByRole("heading",{name:"Travel record"})).toBeVisible();
  await page.goto("/assistant");
  const question = page.getByRole("textbox",{name:"Your question"});
  await question.fill("How much did I spend in USD in the last 30 days?");
  await question.press("Enter");
  await expect(page.getByRole("log")).toContainText("18.57");
  await page.reload();
  await expect(page.getByRole("log")).toContainText("18.57");
  await capture("assistant");
  await page.goto("/budgets");
  await page.getByLabel("Budget currency").selectOption("USD");
  await page.getByRole("button",{name:"Propose from history"}).click();
  await expect(page.locator(".app-page .list-card")).toContainText("USD");
  await page.goto("/goals");
  await page.locator("#gname").fill("Coast trip");
  await page.locator("#gtarget").fill("2025");
  await page.locator("#gcurrency").selectOption("USD");
  await page.getByRole("button",{name:"Create goal",exact:true}).click();
  await expect(page.locator(".goal-card").first()).toContainText("USD");
  await capture("goals");
  await page.goto("/insights");
  await expect(page.locator(".insight-summary")).toContainText("CAD");
  await capture("insights");
  await page.getByLabel("Report currency").selectOption("USD");
  await expect(page.locator(".insight-summary")).toContainText("USD");
  await expect(page.locator(".insight-stat").nth(1)).toContainText("18.57");
  await page.getByRole("button",{name:"Sankey",exact:true}).click();
  await expect(diagram.getByRole("button",{name:/Deficit/})).toContainText("18.57");
  await expect(diagram).not.toContainText("CAD");
  await page.getByRole("button",{name:"Sign out",exact:true}).first().click();
  await page.waitForURL("**/login");
  expect(errors).toEqual([]);
});
