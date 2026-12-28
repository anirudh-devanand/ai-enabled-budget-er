import { expect, test, type Page } from "@playwright/test";
import { join } from "node:path";

async function setup(page: Page, empty = false) {
  const cats = ["Housing", "Groceries", "Dining", "Transit", "Shopping", "Travel", "Other"]
    .map(name => ({ id: name.toLowerCase(), name }));
  const existing = {
    id: "b", household_id: "sample", currency: "CAD", name: "Monthly budget", mode: "flexible",
    revision: "initial", planned_amount: "3450.00",
    categories: [1500, 600, 425, 200, 100, 250, 75].map((n, i) => ({
      category_id: cats[i].id, target: String(n), actual: "35", remaining: String(n - 35), rollover: false,
    })),
  };
  const state = { status: 200, writes: 0, payload: {} };
  await page.route("**/v1/**", async route => {
    const url = new URL(route.request().url());
    if (url.origin !== "http://127.0.0.1:18127") return route.abort();
    switch (url.pathname) {
      case "/v1/users/me": return route.fulfill({ json: { id: "me", mfa_enabled: true } });
      case "/v1/households/": return route.fulfill({ json: [{ id: "sample" }] });
      case "/v1/categories/": return route.fulfill({ json: cats });
      case "/v1/budgets/": return route.fulfill({ json: empty ? [] : [existing] });
      case "/v1/budgets/b": return route.fulfill({ json: existing });
      case "/v1/budgets/plan": {
        state.writes++;
        state.payload = route.request().postDataJSON();
        await new Promise(resolve => setTimeout(resolve, 200));
        return route.fulfill({ status: state.status,
          json: state.status === 200 ? { ...existing, ...state.payload, revision: "saved" } : { detail: "Private" } });
      }
      default: return route.fulfill({ json: [] });
    }
  });
  await page.goto("/plan");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("Sankey builder").click();
  const dialog = page.getByRole("dialog", { name: "Budget builder" });
  const amount = dialog.getByLabel("Amount in CAD");
  const label = dialog.getByLabel("Allocation label");
  const flow = (name: RegExp) => dialog.getByRole("button", { name });
  const capture = async (name: string) => {
    if (!process.env.WONEY_QA_PREVIEW) return;
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: join(process.env.WONEY_QA_PREVIEW, name + ".png"), animations: "disabled" });
  };
  return { state, button, dialog, amount, label, flow, capture };
}

test("split, move, merge, undo and save a labeled plan exactly once", async ({ page }) => {
  await page.setViewportSize({ width: 1370, height: 930 });
  const { state, button, dialog, amount, label, flow, capture } = await setup(page);
  await expect(page.locator(".plan-total")).toContainText("300.00 unassigned");
  await flow(/Edit Dining/).press("Enter");
  await button("Split").click();
  await label.fill("Takeout");
  await button("25%").click();
  await expect(flow(/Edit Dining/)).toContainText("318.75");
  await expect(flow(/Edit Takeout/)).toContainText("106.25");
  const rows = dialog.locator("figure button");
  const ends = dialog.locator("figure svg g rect");
  for (let i = 0; i < await rows.count(); i++) {
    const row = (await rows.nth(i).boundingBox())!;
    const end = (await ends.nth(i).boundingBox())!;
    expect(Math.abs((row.y + row.height / 2) - (end.y + end.height / 2))).toBeLessThan(1);
  }
  await capture("split");
  await button("Split allocation").click();
  await button("Move").click();
  await dialog.getByLabel("Move to").selectOption({ label: "Travel" });
  await amount.fill("50.10");
  await button("Move amount").click();
  await expect(flow(/Edit Travel/)).toContainText("300.10");
  await expect(flow(/Edit Takeout/)).toContainText("56.15");
  await button("Move").click();
  await button("All").click();
  await button("Move amount").click();
  await expect(flow(/Edit Travel/)).toHaveCount(0);
  await button("Undo").click();
  await expect(flow(/Edit Travel/)).toBeVisible();
  await button("Redo").click();
  await expect(flow(/Edit Travel/)).toHaveCount(0);
  await button("Undo").click();
  await flow(/Edit Housing/).click();
  await button("Remove allocation").click();
  await expect(flow(/Allocate Unassigned/)).toContainText("1,800.00");
  await button("Undo").click();
  expect(state.writes).toBe(0);
  await button("Save budget").evaluate(b => { (b as HTMLButtonElement).click(); (b as HTMLButtonElement).click(); });
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("Monthly budget saved.")).toBeVisible();
  expect(state.writes).toBe(1);
  expect(state.payload).toMatchObject({
    budget_id: "b", revision: "initial", currency: "CAD", planned_amount: "3450.00",
    allocations: expect.arrayContaining([
      { category_id: "dining", label: "Takeout", amount: "56.15" },
      { category_id: "dining", label: "Dining", amount: "318.75" },
    ]),
  });
  await page.getByLabel("Filter plan").fill("takeout");
  await expect(page.locator(".txn-row")).toHaveCount(1);
  await expect(page.locator(".txn-row")).toContainText("Takeout");
});

test("start from blank, change the total, adjust with a keyboard, discard safely on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const { state, button, dialog, amount, label, flow, capture } = await setup(page, true);
  await amount.fill("350");
  await button("Start allocating").click();
  await dialog.getByLabel("Spending category").selectOption({ label: "Dining" });
  await label.fill("Meals with friends");
  await amount.fill("350.01");
  await expect(button("Save budget")).toBeDisabled();
  await button("50%").click();
  await dialog.getByRole("slider").press("ArrowRight");
  await expect(amount).toHaveValue("175.01");
  await button("Add to budget").click();
  await expect(flow(/Edit Meals with friends/)).toContainText("175.01");
  await button("Change monthly amount").click();
  await amount.fill("200");
  await button("Set monthly amount").click();
  await expect(flow(/Allocate Unassigned/)).toContainText("24.99");
  await dialog.locator("[data-workspace]").evaluate(el => el.scrollTop = 0);
  await capture("phone");
  await expect(dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
  await page.keyboard.press("Escape");
  await button("Keep editing").click();
  await page.keyboard.press("Escape");
  await button("Discard draft").click();
  await expect(dialog).toHaveCount(0);
  expect(state.writes).toBe(0);
  await page.route("**/v1/budgets/?*", r => r.fulfill({ status: 503, json: {} }));
  await page.getByLabel("Budget currency").selectOption("USD");
  await expect(page.getByRole("alert")).toBeVisible();
  await expect(button("Sankey builder")).toBeDisabled();
});

test("reject duplicate labels, preserve a rejected edit and require reload after stale or unconfirmed writes", async ({ page }) => {
  const { state, button, dialog, label, flow, capture } = await setup(page);
  await label.fill("Dining");
  await button("Apply changes").click();
  await expect(dialog.getByRole("alert")).toContainText("label");
  await label.fill("Rent");
  await button("Apply changes").click();
  await expect(flow(/Edit Rent/)).toBeVisible();
  state.status = 422;
  await button("Save budget").click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  await expect(dialog).not.toContainText("Private");
  await expect(label).toHaveValue("Rent");
  state.status = 409;
  await button("Save budget").click();
  await expect(dialog.getByRole("alert")).toContainText("changed elsewhere");
  await button("Reload budget").click();
  await button("Sankey builder").click();
  await label.fill("Rent");
  state.status = 503;
  await button("Save budget").click();
  await expect(dialog.getByRole("alert")).toContainText("confirm");
  await expect(button("Save budget")).toHaveCount(0);
  await button("Reload budget").click();
  expect(state.writes).toBe(3);
  await page.setViewportSize({ width: 320, height: 740 });
  await page.evaluate(() => document.documentElement.dataset.theme = "dark");
  await button("Sankey builder").click();
  await capture("dark");
  await expect(dialog.locator("[data-workspace]").evaluate(el => el.scrollWidth <= el.clientWidth)).resolves.toBe(true);
});
