import { expect, test, type Page } from "@playwright/test";
import { randomUUID } from "node:crypto";

const identityScript = "https://accounts.google.com/gsi/client";

// Exercise provider handoffs without opening real sign-in pages, sending mail
// or collecting any user details. The identity SDK fixture validates its setup.
async function fixture(page: Page, baseURL: string) {
  const state = { apple: false, open: true, totp: false, google: 0, handoff: 0, activation: 0, sdk: 0, external: 0 };
  const client = "test.apps.googleusercontent.com";
  const serverNonce = randomUUID();
  const appleState = "apple:" + randomUUID();
  const appleCallback = baseURL + "/login/oauth/callback";
  const appleLink = new URL("https://appleid.apple.com/auth/authorize");
  appleLink.searchParams.set("state", appleState);
  appleLink.searchParams.set("redirect_uri", appleCallback);
  const challenge = () => ({
    mfa_required: true, challenge_token: randomUUID(), expires_in_seconds: 300,
    primary_method: state.totp ? "totp" : "email", totp_available: state.totp,
  });
  await page.route("**/*", async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin === baseURL) return route.continue();
    if (state.apple && url.href === appleLink.href) {
      return route.fulfill({ contentType: "text/html", body: `
        <form method="post" action="${appleCallback}">
          <input type="hidden" name="state" value="${appleState}">
          <input type="hidden" name="code" value="${randomUUID()}">
          <button>Approve synthetic Apple sign-in</button>
        </form>` });
    }
    if (url.href === identityScript) {
      state.sdk++;
      return route.fulfill({ contentType: "application/javascript", body: `
        let config;
        window.google = { accounts: { id: {
          initialize(options) { config = options; },
          renderButton(host) {
            if (config.nonce !== "${serverNonce}" || config.client_id !== "${client}" || config.ux_mode !== "popup") return;
            const button = document.createElement("button");
            button.textContent = "Synthetic provider";
            button.onclick = () => config.callback({ credential: crypto.randomUUID() });
            host.appendChild(button);
          }
        } } };
      ` });
    }
    if (url.origin !== "http://127.0.0.1:18127") {
      state.external++;
      return route.abort();
    }
    const json = (body: unknown, status = 200) => route.fulfill({ json: body, status });
    switch (url.pathname) {
      case "/v1/auth/oauth/providers":
        return json({ email_signup_available: state.open, providers: [
          { id: "google", name: "Google", enabled: true, client_id: client, auth_url: null },
          { id: "apple", name: "Apple", enabled: state.apple, auth_url: state.apple ? appleLink.href : null },
        ] });
      case "/v1/auth/register": return json({ id: "demo" }, 201);
      case "/v1/auth/login":
      case "/v1/auth/mfa/resend": return json(challenge());
      case "/v1/auth/oauth/apple/callback": {
        const data = request.postDataJSON();
        if (data.state !== appleState || !data.code || data.redirect_uri !== appleCallback) return json({}, 400);
        return json(challenge());
      }
      case "/v1/auth/oauth/google/nonce": return json({ nonce: serverNonce });
      case "/v1/auth/oauth/google/id-token": {
        if (!request.postDataJSON().credential || request.method() !== "POST") return json({}, 400);
        state.google++;
        return json(challenge());
      }
      case "/v1/auth/oauth/handoff":
        if (!request.postDataJSON().challenge_token) return json({}, 400);
        state.handoff++;
        return json({ pairing_code: randomUUID().replaceAll("-", "").slice(0, 12).toUpperCase(), expires_in_seconds: 120 });
      case "/v1/auth/mfa/verify": return json({ access_token: randomUUID(), token_type: "bearer" });
      case "/v1/auth/mfa/enroll": return json({ secret: randomUUID(), otpauth_uri: "otpauth://totp/Woney?secret=" + randomUUID() });
      case "/v1/auth/mfa/activate":
        if (++state.activation === 1) return json({ detail: "Invalid code" }, 400);
        return json({ recovery_codes: [randomUUID().slice(0, 8)] });
      default: return json([]);
    }
  });
  return state;
}

test("closed signup leaves existing sign-in available and hides unconfigured providers", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.open = false;
  await page.goto("/register");
  await expect(page.getByRole("heading", { name: "Private beta" })).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
  await page.getByRole("link", { name: "Go to sign in" }).click();
  await expect(page.getByRole("button", { name: "Continue with Google" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue with Apple" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Create account" })).toHaveCount(0);
  await expect(page.locator("#email")).toBeEditable();
  expect(state.sdk).toBe(0);
});

test("registration verifies email, then enrolls an authenticator locally and protects recovery codes", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.setViewportSize({ width: 350, height: 785 });
  await page.goto("/register");
  await page.getByLabel("Full name").fill("Maple");
  await page.locator("#email").fill("maple@example.com");
  await page.locator("#password").fill(randomUUID() + "Z9!");
  await page.getByRole("button", { name: "Create account" }).click();
  await expect(page.getByRole("button", { name: "Use recovery code" })).toHaveCount(0);
  await page.getByRole("button", { name: "Resend email code" }).click();
  for (let n = 0; n < 6; n++) await page.locator(".otp-digit").nth(n).fill(String(n));
  await page.getByRole("button", { name: "Add authenticator app" }).click();
  await expect(page.getByRole("img", { name: "Authenticator setup QR code" })).toBeVisible();
  await page.getByText("Show manual setup key").click();
  await expect(page.locator("#mfa-secret")).toBeVisible();
  await page.locator("#mfa-code").fill(Array.from({ length: 6 }, (_, n) => n).join(""));
  await page.locator("#mfa-code").press("Enter");
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  await expect(page.locator("#mfa-code")).toBeEmpty();
  await page.locator("#mfa-code").fill(Array.from({ length: 6 }, (_, n) => n + 1).join(""));
  await page.getByRole("button", { name: "Confirm authenticator" }).click();
  await expect(page.getByRole("list", { name: "Recovery codes" })).toBeVisible();
  await expect(page.locator("#mfa-secret")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  expect(state.sdk + state.external).toBe(0);
});

test("Google popup runs on a separate document and a TOTP account stays on authenticator or recovery", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  state.totp = true;
  await page.goto("/login");
  const document = page.waitForResponse(r => new URL(r.url()).pathname === "/login/google" && r.request().isNavigationRequest());
  await page.getByRole("button", { name: "Continue with Google" }).click();
  const policy = (await document).headers();
  expect(policy["cross-origin-opener-policy"]).toBe("same-origin-allow-popups");
  expect(policy["content-security-policy"]).toContain(identityScript);
  await page.getByRole("button", { name: "Synthetic provider" }).click();
  await expect(page).toHaveURL("/login/mfa");
  await expect(page.locator("script[src*='accounts.google.com']")).toHaveCount(0);
  await expect(page.getByRole("button", { name: /email/i })).toHaveCount(0);
  await page.getByRole("button", { name: "Use recovery code" }).click();
  await expect(page.getByLabel("Recovery code", { exact: true })).toBeEditable();
  expect(state.google).toBe(1);
  expect(state.handoff).toBe(0);
});

test("mobile Google pairing is issued once without any secrets in navigation", async ({ page, baseURL }) => {
  const state = await fixture(page, baseURL!);
  await page.setViewportSize({ width: 320, height: 735 });
  await page.goto("/login/google?mobile=1&intent=login");
  await page.getByRole("button", { name: "Synthetic provider" }).click();
  await expect(page).toHaveURL("/login/pair");
  await expect(page.getByLabel("Pairing code", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
  await page.reload();
  await expect(page.locator("main").getByRole("alert")).toBeVisible();
  expect(state.handoff).toBe(1);
  expect(state.google).toBe(1);
});

test("Apple form POST resolves in the original tab and hands off to phone verification", async ({ page, baseURL }) => {
  // Next middleware canonicalizes loopback hosts to localhost when redirecting.
  // Start on that origin to keep the same tab's return state and secure cookie.
  const origin = baseURL!.replace("127.0.0.1", "localhost");
  const state = await fixture(page, origin);
  state.apple = true;
  await page.goto(origin + "/login?mobile=apple&intent=login");
  await page.getByRole("button", { name: "Continue with Apple" }).click();
  await page.getByRole("button", { name: "Approve synthetic Apple sign-in" }).click();
  await expect(page).toHaveURL(origin + "/login/pair");
  await expect(page.getByLabel("Pairing code", { exact: true })).toBeVisible();
  expect(state.handoff).toBe(1);
  expect(state.google).toBe(0);
});
