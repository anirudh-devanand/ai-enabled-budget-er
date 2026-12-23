import { expect, test, type Page } from "@playwright/test";

const origin = "https://toolbox-iframe.private.fin.ag";
const portal = origin + "/v2/?demo=true&jsRedirect=true";
const connect = "/connect?tab=flinks&household=sample";
const banks = "/v1/connections/";
const loginId = "12345678-1234-1234-1234-123456789abc";

// The cross-origin frame is an intercepted local page. It cannot contact Flinks.
async function fixtures(page: Page) {
  const state = {
    mfa: true,
    mode: "test",
    status: "",
    afterImport: "pending",
    saveError: "",
    portal: portal as string | null,
    opens: 0,
    posts: [] as { path: string; body: unknown }[],
  };
  const bank = () => ({
    id: "linked", provider: "flinks", institution_name: "Flinks Capital", household_id: "sample",
    status: state.status, last_synced_at: null,
  });
  await page.addInitScript(() => {
    if (location.hostname === "127.0.0.1") localStorage.setItem("woney.session", "1");
  });
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === origin && request.resourceType() === "document") {
      state.opens++;
      return route.fulfill({ contentType: "text/html", body: "<main>Canadian fixture</main>" });
    }
    if (url.hostname !== "127.0.0.1") return route.abort();
    if (url.port !== "18127") return route.continue();
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });
    const path = url.pathname;
    const post = request.method() === "POST";
    if (post && path.startsWith(banks)) state.posts.push({ path, body: request.postDataJSON() });
    switch (path) {
      case "/healthz": return json({ flinks_mode: state.mode, flinks_connect_url: origin + "/v2/" });
      case "/v1/users/me": return json({ id: "me", display_name: "Maple", email: "fixture@example.test", mfa_enabled: state.mfa });
      case "/v1/households/": return json([{ id: "sample" }]);
      case "/v1/categories/": return json([]);
      case "/v1/categories/icons": return json({ icons: [], colors: [] });
      case banks:
        if (!post) return json(state.status ? [bank()] : []);
        if (state.saveError) return json({ detail: state.saveError }, 409);
        state.status = state.afterImport;
        return json(bank(), 201);
      case banks + "flinks/portal": return json({ portal_url: state.portal });
      case banks + "linked/sync":
        state.status = "active";
        return json(bank());
      case banks + "flinks/linked/disconnect":
        state.status = "disconnected";
        return json(bank());
      default: return json({}, 404);
    }
  });
  return state;
}

const launch = (page: Page) => page.getByRole("button", { name: "Open test connection" });
const widget = (page: Page) => page.frameLocator("iframe[title='Flinks bank connection']").locator("main");

async function send(page: Page, ...messages: unknown[]) {
  await widget(page).evaluate((_, { messages, target }) => {
    for (const event of messages) window.parent.postMessage(event, target);
  }, { messages, target: new URL(page.url()).origin });
}

async function fits(page: Page) {
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
}

test("Canadian bank links once via redirect URL and can be reviewed, refreshed and disconnected", async ({ page }) => {
  const state = await fixtures(page);
  await page.setViewportSize({ width: 360, height: 810 });
  await page.goto(connect);
  await expect(page.getByRole("heading", { name: "Flinks Capital" })).toBeVisible();
  await launch(page).press("Enter");
  await expect(widget(page)).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel" })).toBeDisabled();
  await fits(page);
  const redirect = { step: "REDIRECT", url: "https://example.org/?loginId=" + loginId + "&institution=FlinksCapital" };
  await send(page, JSON.stringify(redirect), redirect);
  await expect(page).toHaveURL(/account#connections$/);
  await expect(page.getByText(/Transactions are still being prepared/)).toBeVisible();
  expect(state.posts).toEqual([
    { path: banks + "flinks/portal", body: { household_id: "sample" } },
    { path: banks, body: { household_id: "sample", login_id: loginId } },
  ]);
  await page.getByRole("button", { name: "Sync", exact: true }).click();
  await expect(page.locator(".status-pill")).toHaveText("active");
  await page.goto(connect);
  await expect(launch(page)).toHaveCount(0);
  await page.getByRole("link", { name: "Review linked banks" }).click();
  await expect(page.locator(".status-pill")).toHaveText("active");
  const disconnect = page.getByRole("button", { name: "Disconnect", exact: true });
  await disconnect.click();
  await expect(page.getByText(/won’t delete records at Flinks/)).toBeVisible();
  await fits(page);
  await page.locator(".bank-row").getByRole("button", { name: "Cancel" }).click();
  expect(state.posts).toHaveLength(3);
  await disconnect.click();
  await page.getByRole("button", { name: "Confirm disconnect" }).click();
  await expect(page.locator(".status-pill")).toHaveText("disconnected");
  expect(state.posts.at(-1)).toEqual({ path: banks + "flinks/linked/disconnect", body: null });
  await page.goto(connect);
  await expect(launch(page)).toBeEnabled();
});

test("rejects a mismatched frame, supports expired sessions, refusal and voluntary exit", async ({ page }) => {
  const state = await fixtures(page);
  state.portal = "https://other-iframe.private.fin.ag/v2/?demo=true";
  await page.goto(connect);
  await launch(page).click();
  await expect(page.locator("main").getByRole("alert")).toContainText("couldn’t verify");
  expect(state.opens).toBe(0);
  state.portal = portal;
  for (const step of ["COMPONENT_CLOSE_SESSION", "COMPONENT_DENY_CONSENT", "TOKEN_INVALID"]) {
    await launch(page).click();
    await send(page, { step });
    await expect(launch(page)).toBeEnabled();
  }
  await expect(page.getByText(/session ended/)).toBeVisible();
  await launch(page).click();
  await page.getByRole("button", { name: "Close Flinks" }).click();
  await expect(launch(page)).toBeEnabled();
  expect(state.posts.filter((p) => p.path === banks)).toHaveLength(0);
});

test("ignores unrelated messages and malformed IDs, protects provider errors, prevents blind retry", async ({ page }) => {
  const state = await fixtures(page);
  state.saveError = "SENSITIVE_FIXTURE";
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto(connect);
  await launch(page).click();
  await expect(widget(page)).toBeVisible();
  await page.evaluate(({ origin, loginId }) => {
    const data = { step: "REDIRECT", loginId };
    const source = document.querySelector("iframe")!.contentWindow;
    window.dispatchEvent(new MessageEvent("message", { data, origin, source: window }));
    window.dispatchEvent(new MessageEvent("message", { data, origin: "https://other.example", source }));
  }, { origin, loginId });
  await send(page, "malformed", { step: "ACCOUNT_SELECTED", loginId }, { step: "REDIRECT", loginId: "-".repeat(36) });
  await expect(page.getByText(/didn’t confirm/)).toBeVisible();
  expect(state.posts.filter((p) => p.path === banks)).toHaveLength(0);
  await launch(page).click();
  await send(page, { step: "REDIRECT", loginId });
  await expect(page.getByRole("link", { name: "Review linked banks" })).toBeVisible();
  await expect(launch(page)).toHaveCount(0);
  await expect(page.locator("main")).not.toContainText("SENSITIVE_FIXTURE");
  await fits(page);
});

test("a returning bank reconnects the original link and cannot create a second one", async ({ page }) => {
  const state = await fixtures(page);
  state.status = "reauth";
  await page.goto("/account#connections");
  await page.getByRole("link", { name: "Reconnect with Flinks" }).click();
  await page.getByRole("button", { name: "Reconnect with Flinks" }).click();
  await send(page, { step: "REDIRECT", loginId });
  await expect(page).toHaveURL(/dashboard$/);
  expect(state.posts).toEqual([
    { path: banks + "flinks/portal", body: { household_id: "sample", connection_id: "linked" } },
    { path: banks + "linked/sync", body: null },
  ]);
});

test("requires MFA and does not mix test and live environments", async ({ page }) => {
  const state = await fixtures(page);
  state.mfa = false;
  await page.goto(connect);
  await expect(page.getByRole("link", { name: /Turn on email verification/ })).toBeVisible();
  state.mfa = true;
  state.mode = "live";
  await page.reload();
  await expect(page.getByText(/Flinks is unavailable/)).toBeVisible();
  await page.getByRole("link", { name: "Upload a PDF or CSV" }).click();
  await expect(page.getByLabel("Institution", { exact: true })).toBeVisible();
  expect(state.posts).toHaveLength(0);
});

test("an errored test link is repaired in place without opening another frame when consent is current", async ({ page }) => {
  const state = await fixtures(page);
  state.status = "error";
  state.portal = null;
  await page.goto(connect);
  await page.getByRole("link", { name: "Reconnect with Flinks" }).click();
  await page.getByRole("button", { name: "Reconnect with Flinks" }).click();
  await expect(page).toHaveURL(/dashboard$/);
  expect(state.opens).toBe(0);
  expect(state.posts).toEqual([
    { path: banks + "flinks/portal", body: { household_id: "sample", connection_id: "linked" } },
    { path: banks + "linked/sync", body: null },
  ]);
});

test("a concurrent link redirects the user to the existing account", async ({ page }) => {
  const state = await fixtures(page);
  state.saveError = "flinks_duplicate";
  await page.goto(connect);
  await launch(page).evaluate((button: HTMLButtonElement) => {
    button.click();
    button.click();
  });
  await send(page, { step: "REDIRECT", LoginId: loginId });
  await expect(page.getByText("This bank is already linked.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Review linked banks" })).toHaveAttribute("href", "/account#connections");
  expect(state.opens).toBe(1);
  expect(state.posts).toHaveLength(2);
});
