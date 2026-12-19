import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests (acceptance item 11 and later reader flows). They run the
 * built server, so `pnpm build` first; `pnpm test:e2e` runs them.
 */
export default defineConfig({
  testDir: "e2e",
  timeout: 60_000,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI ? "github" : "list",
  use: { trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
