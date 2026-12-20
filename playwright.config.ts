import { defineConfig } from "@playwright/test";

// Runs against a local web build. Provider requests are always intercepted in fixture tests.
export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  timeout: 75_000,
  expect: { timeout: 15_000 },
  reporter: "list",
  use: {
    baseURL: "http://127.0.0.1:3197",
    channel: process.env.WONEY_BROWSER_CHANNEL || undefined,
    trace: "off",
    screenshot: "off",
    video: "off",
    reducedMotion: "reduce",
  },
  webServer: {
    command: "node ../../node_modules/next/dist/bin/next start -p 3197 -H 127.0.0.1",
    cwd: "./apps/web",
    url: "http://127.0.0.1:3197",
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    env: { NEXT_PUBLIC_API_URL: "http://127.0.0.1:18127" },
  },
});
