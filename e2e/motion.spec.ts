import { expect, test } from "@playwright/test";

for (const width of [1440, 390]) {
  test(`homepage motion and photo-free sign-in at ${width}px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const origin = new URL(baseURL!).origin;
    const photos: string[] = [];
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url());
      const asset = url.searchParams.get("url") ?? url.pathname;
      if (/\/brand\/inlet\.(webp|svg)/i.test(asset)) photos.push(asset);
      if (url.pathname === "/v1/auth/oauth/providers") {
        return route.fulfill({ json: { providers: [] } });
      }
      return url.origin === origin ? route.continue() : route.abort();
    });

    await page.goto("/");
    const scene = page.locator(".cover svg.mint-scene, .cover .mint-scene svg");
    const control = page.locator("button.motion-control");
    const states = () => page.evaluate(() => {
      const groups = document.querySelectorAll(".cover .mint-scene g");
      const values = new Set<string>();
      groups.forEach((group) => {
        for (const animation of group.getAnimations()) {
          if (!(animation instanceof CSSAnimation)) continue;
          values.add(animation.playState);
          getComputedStyle(group).animationPlayState.split(", ").forEach((state) => values.add(state));
        }
      });
      return Array.from(values);
    });
    await expect(scene).toBeVisible();
    await expect(control).toHaveAccessibleName("Pause animation");
    await expect.poll(states).toEqual(["running"]);
    await control.click();
    await expect(control).toHaveAccessibleName("Play animation");
    await expect.poll(states).toEqual(["paused"]);
    await control.press("Enter");
    await expect(control).toHaveAccessibleName("Pause animation");
    await expect.poll(states).toEqual(["running"]);

    await page.emulateMedia({ reducedMotion: "reduce" });
    await expect(control).toBeHidden();
    await expect(scene).toBeVisible();
    await expect.poll(states).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    await page.emulateMedia({ reducedMotion: "no-preference" });
    const providers = page.waitForResponse("**/v1/auth/oauth/providers");
    await page.goto("/login");
    expect((await providers).ok()).toBe(true);
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
    expect(photos).toEqual([]);
  });
}
