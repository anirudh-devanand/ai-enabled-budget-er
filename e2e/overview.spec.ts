import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

async function fits(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    if (document.documentElement.scrollWidth <= innerWidth + 1) return [];
    return [String(document.documentElement.scrollWidth), ...Array.from(document.querySelectorAll("body *"))
      .filter(el => el.getBoundingClientRect().right > innerWidth + 1)
      .map(el => el.tagName + "." + el.getAttribute("class") + " " + Math.round(el.getBoundingClientRect().right))
      .slice(0, 12)];
  }), {timeout:2000}).toEqual([]);
}

for (const width of [320, 800, 1400]) {
  test("public sample, actions and keyboard navigation at " + width + "px", async ({ page }) => {
    await page.setViewportSize({width, height:820});
    await page.emulateMedia({colorScheme:width < 810 ? "dark" : "light"});
    await page.goto("/");
    await page.evaluate(() => document.fonts.ready);
    await fits(page);
    await expect(page.locator("header").getByRole("link",{name:"Sign in"})).toHaveAttribute("href","/login");
    await expect(page.locator('a[href="/register"]')).toHaveCount(0);
    if (width === 320) {
      const menu = page.getByRole("button", {name:"Open menu"});
      await menu.click();
      await expect(page.getByRole("navigation")).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toBeVisible();
    }
    await page.getByRole("link",{name:"Explore a sample"}).click();
    const total = page.locator(".sample strong");
    await expect(total).toContainText("9,281.65");
    await page.getByRole("button",{name:"USD"}).press("Enter");
    await expect(total).toContainText("4,640.55");
    await expect(page.locator(".sample")).not.toContainText("Credit card");
    await page.getByRole("button",{name:"Explore cash flow"}).click();
    const chart = page.getByRole("figure",{name:"Cash flow diagram"});
    await expect(chart).toContainText(/USD\s*325\.00 left over/);
    await chart.getByRole("button",{name:/Housing/}).click();
    await expect(chart.locator("figcaption")).toContainText("420.00");
    await page.getByRole("button",{name:"CAD",exact:true}).click();
    await expect(chart).toContainText(/CAD\s*1,800\.00 left over/);
    await fits(page);
    await page.getByRole("button",{name:"Spending"}).press("Space");
    await expect(page.getByText(/Filter transactions by merchant/)).toBeVisible();
    await page.locator("summary").first().press("Enter");
    await expect(page.locator("details").first().locator("p")).toBeVisible();
    await fits(page);
  });
}

const accounts = [
  {id:"a", name:"Spending", type:"checking", balance:"300", currency:"CAD", provider:"demo"},
  {id:"b", name:"Card", type:"credit", balance:"-25.20", currency:"CAD", provider:"demo"},
  {id:"c", name:"Investing", type:"investment", balance:"1500", currency:"CAD", provider:"snaptrade"},
  {id:"d", name:"USD Savings", type:"savings", balance:"302.50", currency:"USD", provider:"demo"},
  {id:"e", name:"Hidden savings", hidden:true, balance:"490", currency:"CAD", provider:"demo"},
  {id:"f", name:"Statement", balance:null, currency:"CAD", provider:"csv"},
  {id:"g", name:"Former bank", balance:null, currency:"CAD", provider:"plaid", sync_status:"disconnected"},
];

async function fixtures(page: Page, activityOnly = false) {
  let fail = false;
  let edits = 0;
  let release!: () => void;
  const waiting = new Promise<void>(resolve => {release = resolve;});
  let merchant = "Coffee";
  await page.route("**/v1/**", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== "http://127.0.0.1:18127") return route.abort();
    const json = (body: unknown, status = 200) => route.fulfill({json:body, status});
    const currency = url.searchParams.get("currency");
    const id = activityOnly ? "f" : "a";
    switch(url.pathname) {
      case "/v1/users/me": return json({id:"me",display_name:"Maple",mfa_enabled:true});
      case "/v1/households/": return json([{id:"sample"}]);
      case "/v1/goals/": return json([]);
      case "/v1/categories/": return json([{id:"c", name:"Dining"}]);
      case "/v1/connections/accounts":
        if (fail) return route.abort();
        return json(activityOnly ? [accounts[5]] : accounts);
      case "/v1/connections/holdings": return json({items:activityOnly ? [] : [
        {id:"one",account_id:"c",symbol:"DEMO",currency:"CAD",quantity:"10",market_value:"1400"}
      ]});
      case "/v1/metrics/period-summary":
        return json({currency, days:30, income_total:"100.00",spending_total:"15.15",net:"84.85"});
      case "/v1/connections/transactions":
        return json({items:[{id:"t1",account_id:id,display_name:merchant,merchant_name:merchant,date:"2026-04-02",
          raw_description:"Cafe",amount:"-8.33",currency:"CAD",category_id:"c",category_name:"Dining",needs_review:false}],total:1});
      case "/v1/transactions/t1/category":
        edits++;
        if (edits === 1) {
          await waiting;
          return json({},422);
        }
        merchant = request.postDataJSON().merchant_name;
        return json({reapplied_count:0});
      default: return json({},404);
    }
  });
  return {fail: (value: boolean) => {fail = value;}, edits: () => edits, release};
}

test("separate balances, stale accounts, retry and persistent Home masking", async ({page}) => {
  const controls = await fixtures(page);
  controls.fail(true);
  await page.setViewportSize({width:390,height:844});
  await page.goto("/dashboard");
  await expect(page.locator("main").getByRole("alert")).toContainText("Try again");
  controls.fail(false);
  await page.getByRole("button",{name:"Try again"}).click();
  const ledger = page.getByRole("region",{name:"Balances"});
  await expect(ledger).toContainText("1,774.80");
  await expect(ledger).toContainText("302.50");
  await expect(ledger).toContainText("out of date");
  await expect(page.getByText("Hidden savings")).toHaveCount(0);
  await expect(page.getByText("Former bank")).toHaveCount(0);
  await expect(page.getByText("Activity only",{exact:true})).toBeVisible();
  await page.getByLabel("Cash flow currency").selectOption("USD");
  await expect(page.locator(".monthly-summary dd").first()).toContainText("USD");
  await fits(page);
  await page.getByRole("button",{name:"Hide amounts"}).click();
  await page.reload();
  await expect(page.getByRole("button",{name:"Show amounts"})).toBeVisible();
  await expect(page.locator("main")).not.toContainText(/1,774|8\.33|302\.50|1,400|84\.85/);
  await page.getByRole("button",{name:"Show amounts"}).click();
  await expect(ledger).toContainText("1,774.80");
});

test("statement only activity can be masked without inventing a balance", async ({page}) => {
  await fixtures(page, true);
  await page.goto("/dashboard");
  await expect(page.getByText("No balance reported")).toBeVisible();
  await expect(page.locator("main")).toContainText("8.33");
  await page.getByRole("button",{name:"Hide amounts"}).click();
  await expect(page.locator("main")).not.toContainText("8.33");
});

test("activity correction submits once on Enter and keeps the draft after failure", async ({ page }) => {
  const controls = await fixtures(page);
  await page.setViewportSize({width:320,height:820});
  await page.goto("/transactions");
  await page.getByRole("button",{name:"Edit type"}).click();
  const field = page.getByLabel("Merchant name");
  await field.fill("Maple Café");
  await field.press("Enter");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("button",{name:"Saving…"})).toBeDisabled();
  await expect.poll(controls.edits).toBe(1);
  controls.release();
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await expect(field).toHaveValue("Maple Café");
  await fits(page);
  await field.press("Enter");
  await expect(page.getByText("Maple Café",{exact:true})).toBeVisible();
  expect(controls.edits()).toBe(2);
});


test("sign-in and public navigation work without connecting an external service", async ({page}) => {
  const errors: string[] = [];
  page.on("pageerror", error => errors.push(error.name));
  await page.route("**/v1/**", route => route.fulfill({json:{providers:[]}}));
  const capture = async (name: string) => {
    await page.evaluate(() => document.fonts.ready);
    await fits(page);
    if (process.env.WONEY_QA_PREVIEW) {
      await page.screenshot({path:join(process.env.WONEY_QA_PREVIEW, name + ".png"), animations:"disabled"});
    }
  };
  await page.setViewportSize({width:1320, height:910});
  await page.goto("/");
  await expect(page.getByRole("heading", {level:1})).toBeVisible();
  await capture("website");
  await page.getByRole("button", {name:"Switch to dark mode"}).click();
  await expect(page.locator("html")).toHaveAttribute("data-theme","dark");
  await page.getByRole("button", {name:"Switch to light mode"}).click();
  await page.setViewportSize({width:390, height:844});
  await capture("mobile-web");
  await page.locator("header").getByRole("link", {name:"Sign in"}).click();
  await expect(page.getByLabel("Password", {exact:true})).toBeVisible();
  await capture("login-narrow");
  await page.setViewportSize({width:1320, height:910});
  await capture("login-wide");
  await page.getByRole("link", {name:/forgot password/i}).click();
  await expect(page).toHaveURL(/forgot-password/);
  await page.goto("/privacy");
  await expect(page.getByRole("heading", {name:"Privacy in Woney"})).toBeVisible();
  expect(errors).toEqual([]);
});


test("email sign-in remains usable if the provider list is malformed", async ({page}) => {
  await page.route("**/v1/**", route => route.fulfill({json:[]}));
  for (const path of ["/login", "/register"]) {
    await page.goto(path);
    await expect(page.getByText(/Sign-in providers unavailable/)).toBeVisible();
    await expect(page.locator("#email")).toBeEditable();
    await expect(page.locator("#password")).toBeEditable();
  }
});

test("account creation stays complete after a sign-in code failure", async ({page}) => {
  const attempts: string[] = [];
  await page.route("**/v1/**", route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:18127") return route.abort();
    if (url.pathname === "/v1/auth/oauth/providers") return route.fulfill({json:{providers:[]}});
    attempts.push(url.pathname);
    if (url.pathname === "/v1/auth/register") return route.fulfill({status:201, json:{id:"sample"}});
    if (url.pathname === "/v1/auth/login" && attempts.length === 3) return route.fulfill({json:{
      mfa_required:true, challenge_token:randomUUID(), primary_method:"email", expires_in_seconds:300,
    }});
    if (url.pathname === "/v1/auth/login") return route.fulfill({status:503, json:{
      detail:"We couldn't send a sign-in code. Try signing in again in a few minutes.",
    }});
    return route.fulfill({status:404, json:{}});
  });
  await page.setViewportSize({width:390, height:844});
  await page.emulateMedia({colorScheme:"dark"});
  await page.goto("/register");
  await page.getByLabel("Full name").fill("Maple Tester");
  await page.getByLabel("Email", {exact:true}).fill("sample@example.com");
  await page.getByLabel("Password", {exact:true}).fill(randomUUID() + "Z9!");
  await page.getByRole("button", {name:"Create account"}).click();
  await expect(page.getByRole("heading", {name:"Account created"})).toBeVisible();
  await expect(page.locator("main").getByRole("alert")).toContainText("couldn't send a sign-in code");
  await expect(page.locator("main").getByRole("alert")).toHaveCSS("background-color", "rgb(255, 240, 237)");
  await expect(page.getByText(/same email and password/)).toBeVisible();
  await expect(page.getByRole("button", {name:"Create account"})).toHaveCount(0);
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  const retry = page.getByRole("link", {name:"Go to sign in"});
  await expect(retry).toHaveAttribute("href", "/login");
  await expect(retry).toHaveCSS("color", "rgb(255, 255, 255)");
  await fits(page);
  await retry.press("Enter");
  await expect(page).toHaveURL("/login");
  await expect(page.getByLabel("Password", {exact:true})).toHaveValue("");
  expect(attempts).toEqual(["/v1/auth/register", "/v1/auth/login"]);
  await page.getByLabel("Email", {exact:true}).fill("sample@example.com");
  await page.getByLabel("Password", {exact:true}).fill(randomUUID() + "Z9!");
  await page.getByRole("button",{name:"Sign in", exact:true}).click();
  await expect(page).toHaveURL("/login/mfa");
  await expect(page.getByRole("heading",{name:"Confirm it’s you"})).toBeVisible();
  expect(attempts).toEqual(["/v1/auth/register", "/v1/auth/login", "/v1/auth/login"]);
});
