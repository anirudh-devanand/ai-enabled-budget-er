import { expect, test } from "@playwright/test";
import type { MessageResponse } from "@woney/api-client";

for (const [width, colorScheme] of [[1360, "light"], [375, "dark"]] as const) {
  test("assistant delivery and recovery at " + width + "px", async ({ page }) => {
    await page.setViewportSize({ width, height: 860 });
    await page.emulateMedia({ colorScheme, reducedMotion: "reduce" });
    const clientErrors: string[] = [];
    page.on("pageerror", (error) => clientErrors.push(error.message));
    let owner = "test-owner";
    let created = 0;
    let mode = "ok";
    const posted: string[] = [];
    const history: MessageResponse[] = [];
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });

    await page.route("**/v1/**", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== "http://127.0.0.1:18127") return route.abort();
      const result = (json: unknown, status = 200) => route.fulfill({ json, status });
      if (url.pathname === "/v1/users/me") {
        return result({ id: owner, mfa_enabled: true, display_name: "Example" });
      }
      if (url.pathname === "/v1/households/") {
        return result([{ id: "demo", name: "Example household" }]);
      }
      if (url.pathname === "/v1/assistant/conversations") {
        if(request.method()==="GET") return result(created&&owner==="test-owner"?[{id:"chat-1",household_id:"demo",title:"Balances"}]:[]);
        return result({ id: "chat-" + ++created, household_id: "demo" }, 201);
      }
      if (url.pathname.endsWith("/messages")) {
        if (request.method() === "GET") return result(history);
        const question = request.postDataJSON().message;
        posted.push(question);
        if (mode === "reject") return result({ detail: "Please try again." }, 422);
        if (mode === "unknown") return route.abort();
        if (posted.length === 1) await pending;
        const reply = {
          id: "r" + posted.length,
          role: "assistant",
          content: "Net worth by currency\n$1,500.00 CAD\n$410.00 USD",
          tool_name: null,
        };
        history.push({ id: "q" + posted.length, role: "user", content: question, tool_name: null }, reply);
        return mode === "lost" ? route.abort() : result(reply);
      }
      return result({}, 404);
    });

    await page.goto("/assistant");
    const input = page.getByRole("textbox", { name: "Your question" });
    const log = page.getByRole("log");
    await expect(input).toBeVisible();
    expect(created).toBe(0);
    await page.getByRole("button", { name: /my net worth/ }).click();
    await expect(input).toBeFocused();
    await input.press("Shift+Enter");
    await input.pressSequentially("Please explain.");
    await input.press("Enter");
    await expect.poll(() => posted.length).toBe(1);
    await input.press("Enter");
    release();
    await expect(log).toContainText("1,500.00 CAD");
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("\n");
    expect(created).toBe(1);

    mode = "reject";
    await input.fill("How much did I spend on groceries?");
    await input.press("Enter");
    await expect(page.getByRole("alert").filter({ hasText: /try again/i })).toBeVisible();
    await expect(input).toHaveValue("How much did I spend on groceries?");

    mode = "lost"; // Server saved the reply but the browser missed it.
    await input.press("Enter");
    await expect(input).toHaveValue("");
    await expect(log).toContainText("groceries");
    expect(posted).toHaveLength(3);
    await page.reload();
    await expect(log).toContainText("groceries");
    expect(created).toBe(1);

    mode = "unknown";
    await input.fill("What about USD?");
    await input.press("Enter");
    await expect(input).toHaveValue("What about USD?");
    await page.getByRole("button", { name: "Check for reply" }).click();
    await expect(page.getByRole("button", { name: "Resend" })).toBeVisible();
    expect(posted).toHaveLength(4);
    mode = "ok";
    await page.getByRole("button", { name: "Resend" }).click();
    await expect(input).toHaveValue("");
    expect(posted).toHaveLength(5);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    owner = "another-owner";
    await page.reload();
    await expect(input).toBeVisible();
    await expect(log).toHaveCount(0);
    expect(created).toBe(1);
    expect(clientErrors).toEqual([]);
  });
}
