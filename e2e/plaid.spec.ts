import { expect, test, type Page } from "@playwright/test";

const script = "https://cdn.plaid.com/link/v2/stable/link-initialize.js";
const plaid = "/v1/connections/plaid";
const connect = "/connect?household=sample";
const bankName = "Tartan-Dominion Bank of Canada";

// The real wrapper is exercised. Neither the CDN nor a real Plaid endpoint is contacted.
const linkFixture = `
  window.linkEvents = [];
  window.Plaid = { create(config) {
    window.linkEvents.push("create");
    window.finishLoading = () => config.onLoad();
    window.cancel = () => config.onExit(null, {});
    window.expire = () => config.onExit({error_code: "INVALID_LINK_TOKEN"}, {});
    window.finish = () => config.onSuccess(config.token === "update" ? null : "public-fixture", {
      link_session_id: "session-fixture", accounts: [{name:"ignored"}], institution: {name:"ignored"}
    });
    return {
      open() { window.linkEvents.push("open"); },
      exit() { window.cancel(); },
      destroy() { window.linkEvents.push("destroy"); }
    };
  } };
`;

async function fixtures(page: Page) {
  const state = {
    mode: "test",
    mfa: true,
    status: "pending",
    linkFailure: "",
    saveFailure: "",
    scriptBlocked: false,
    posts: [] as Array<{ path: string; body: unknown }>,
  };
  const bank = () => ({
    id: "bank", household_id: "sample", provider: "plaid", institution_name: bankName,
    status: state.status, last_synced_at: null,
  });
  await page.addInitScript(() => {
    if (location.hostname === "127.0.0.1") localStorage.setItem("woney.session", "1");
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.href === script) {
      if (state.scriptBlocked) return route.abort();
      return route.fulfill({ contentType: "text/javascript", body: linkFixture });
    }
    if (url.hostname !== "127.0.0.1") return route.abort();
    if (url.port !== "18127") return route.continue();
    const json = (value: unknown, status = 200) => route.fulfill({ json: value, status });
    const path = url.pathname;
    const body = request.postDataJSON();
    if (request.method() === "POST" && path.startsWith(plaid)) state.posts.push({ path, body });
    switch (path) {
      case "/healthz": return json({ plaid_mode: state.mode, flinks_mode: "disabled" });
      case "/v1/users/me": return json({ id: "me", display_name: "Maple", email: "fixture@example.test", mfa_enabled: state.mfa });
      case "/v1/households/": return json([{ id: "sample" }]);
      case "/v1/categories/": return json([]);
      case "/v1/categories/icons": return json({ icons: [], colors: [] });
      case "/v1/connections/": return json([bank()]);
      case "/v1/connections/bank/sync":
        state.status = "active";
        return json(bank());
      case plaid + "/link-token":
        if (state.linkFailure) return json({ detail: state.linkFailure }, 503);
        return json({ link_token: body.connection_id ? "update" : "new", update_mode: !!body.connection_id });
      case plaid:
      case plaid + "/sandbox":
      case plaid + "/bank/reauth-complete":
        if (state.saveFailure) return json({ detail: state.saveFailure }, 409);
        return json(bank(), 201);
      case plaid + "/bank/disconnect":
        state.status = "disconnected";
        return json(bank());
      default: return json({}, 404);
    }
  });
  return state;
}

const linkEvents = (page: Page) => page.evaluate<string[]>("window.linkEvents");
async function ready(page: Page) {
  await expect(page.getByRole("button", { name: "Preparing Link…" })).toBeDisabled();
  await page.waitForFunction("typeof window.finishLoading === 'function'");
  await page.evaluate("window.finishLoading()");
}

async function fits(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

test("prepares once, handles voluntary exit, saves once and manages the pending import", async ({ page }) => {
  const state = await fixtures(page);
  await page.setViewportSize({ width: 360, height: 810 });
  await page.goto(connect);
  await ready(page);
  expect(await linkEvents(page)).toEqual(["create"]);
  const open = page.getByRole("button", { name: "Open Plaid Link" });
  await open.press("Enter");
  await page.evaluate("window.cancel()");
  await expect(page.locator("main").getByRole("alert")).toHaveCount(0);
  await open.click();
  await page.evaluate("window.finish(); window.finish()");
  await expect(page).toHaveURL(/account#connections$/);
  await expect(page.getByText(/Transactions are still being prepared/)).toBeVisible();
  expect(await linkEvents(page)).toEqual(["create", "open", "open", "destroy"]);
  expect(state.posts).toEqual([
    { path: plaid + "/link-token", body: { household_id: "sample" } },
    { path: plaid, body: { household_id: "sample", public_token: "public-fixture", link_session_id: "session-fixture" } },
  ]);
  await fits(page);
  await page.getByRole("button", { name: "Sync", exact: true }).click();
  await expect(page.locator(".status-pill")).toHaveText("active");
  const disconnect = page.getByRole("button", { name: "Disconnect", exact: true });
  await disconnect.click();
  await expect(page.getByText(/keep your imported accounts/)).toBeVisible();
  await page.locator(".bank-row").getByRole("button", { name: "Cancel" }).click();
  expect(state.posts).toHaveLength(2);
  await disconnect.click();
  await page.getByRole("button", { name: "Confirm disconnect" }).click();
  await expect(page.locator(".status-pill")).toHaveText("disconnected");
  await expect(page.locator(".bank-row button")).toHaveCount(0);
  expect(state.posts.at(-1)).toEqual({ path: plaid + "/bank/disconnect", body: null });
});

test("Canadian sandbox shortcut uses only the household even if CDN is blocked", async ({ page }) => {
  const state = await fixtures(page);
  state.scriptBlocked = true;
  state.status = "error";
  await page.setViewportSize({ width: 320, height: 800 });
  await page.goto(connect);
  await expect(page.getByRole("button", { name: "Reload page" })).toBeVisible();
  await expect(page.getByText(bankName)).toBeVisible();
  await fits(page);
  await page.getByRole("button", { name: "Add test bank" }).click();
  await expect(page.getByText(/Choose Sync to retry/)).toBeVisible();
  expect(state.posts.filter(({ path }) => !path.endsWith("link-token"))).toEqual([
    { path: plaid + "/sandbox", body: { household_id: "sample" } },
  ]);
});

test("a reauth response repairs the original connection without a new token exchange", async ({ page }) => {
  const state = await fixtures(page);
  state.status = "reauth";
  await page.goto(connect);
  await page.getByRole("button", { name: "Add test bank" }).click();
  await page.getByRole("link", { name: "Reconnect with Plaid" }).click();
  await expect(page).toHaveURL(/household=sample&reconnect=bank/);
  await ready(page);
  await expect(page.getByRole("button", { name: "Add test bank" })).toHaveCount(0);
  await page.getByRole("button", { name: "Reconnect with Plaid" }).click();
  state.status = "active";
  await page.evaluate("window.finish()");
  await expect(page).toHaveURL(/dashboard$/);
  expect(state.posts.slice(-2)).toEqual([
    { path: plaid + "/link-token", body: { household_id: "sample", connection_id: "bank" } },
    { path: plaid + "/bank/reauth-complete", body: {} },
  ]);
  expect(state.posts.some(({ path }) => path === plaid)).toBe(false);
});

test("live mode omits synthetic controls, retries expired tokens and directs duplicates to Account", async ({ page }) => {
  const state = await fixtures(page);
  state.mode = "live";
  await page.goto(connect);
  await ready(page);
  await expect(page.getByRole("button", { name: "Add test bank" })).toHaveCount(0);
  const open = page.getByRole("button", { name: "Open Plaid Link" });
  await open.click();
  await page.evaluate("window.expire()");
  await expect(page.locator("main").getByRole("alert")).toContainText("expired");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect.poll(() => linkEvents(page)).toEqual(["create", "open", "destroy", "create"]);
  await ready(page);
  state.saveFailure = "plaid_duplicate";
  await open.click();
  await page.evaluate("window.finish(); window.finish()");
  await expect(page.locator("main").getByRole("alert")).toContainText("already linked");
  await expect(page.getByRole("link", { name: "Review linked banks" })).toHaveAttribute("href", "/account#connections");
  expect(state.posts.filter(({ path }) => path === plaid)).toHaveLength(1);
});

test("MFA gates initialization and unexpected provider responses remain private", async ({ page }) => {
  const state = await fixtures(page);
  state.mfa = false;
  await page.goto(connect);
  await expect(page.getByText("Open Account security")).toBeVisible();
  await expect(page.getByRole("button", { name: "Add test bank" })).toHaveCount(0);
  expect(state.posts).toHaveLength(0);
  state.mfa = true;
  state.linkFailure = "plaid_setup";
  await page.reload();
  await expect(page.locator("main").getByRole("alert")).toContainText("Plaid setup is incomplete");
  state.linkFailure = "";
  state.saveFailure = "internal-fixture-error";
  await page.getByRole("button", { name: "Try again" }).click();
  await ready(page);
  await page.getByRole("button", { name: "Open Plaid Link" }).click();
  await page.evaluate("window.finish()");
  await expect(page.locator("main").getByRole("alert")).toContainText("Check your linked banks");
  await expect(page.locator("body")).not.toContainText("internal-fixture-error");
  await expect(page.getByRole("button", { name: "Add test bank" })).toHaveCount(0);
});
