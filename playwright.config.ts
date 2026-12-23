import { defineConfig, devices } from "@playwright/test";

const PORT = 8788;

/**
 * End-to-end tests run against `npm run e2e:serve`: the real Worker under `wrangler dev`, on an
 * empty local database built from migrations/. Nothing reaches Mercury, Claude or Cloudflare.
 */
export default defineConfig({
  testDir: "./e2e",
  // Not `*.test.ts`: those are the unit tests vitest runs inside the Workers runtime.
  testMatch: "**/*.e2e.ts",
  // One worker: the tests share one database.
  workers: 1,
  // No retries: a test that only passes on a second attempt is a flaky test, and should show as one.
  retries: 0,
  forbidOnly: !!process.env.CI,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${PORT}`,
    trace: "retain-on-failure",
    launchOptions: {
      // For machines whose Chromium is not the one this Playwright version downloads.
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE || undefined,
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: "npm run e2e:serve",
    url: `http://localhost:${PORT}`,
    // Always a fresh server: e2e:serve starts from an empty database.
    reuseExistingServer: false,
    timeout: 180_000,
  },
});
