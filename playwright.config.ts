import { defineConfig, type PlaywrightTestOptions, type PlaywrightWorkerOptions } from "@playwright/test";

// The public demo, as a phone would see it: 390x844, touch, Chromium.
const E2E_USE: Partial<PlaywrightTestOptions & PlaywrightWorkerOptions> = {
  browserName: "chromium",
  baseURL: process.env.E2E_BASE_URL || "https://clearsweep.vercel.app",
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
  timezoneId: "America/Detroit",
  serviceWorkers: "block",
  actionTimeout: 20_000,
  navigationTimeout: 45_000,
  trace: "retain-on-failure",
  screenshot: "only-on-failure",
};

export default defineConfig({
  // Both suites touch a shared database, so nothing runs in parallel.
  workers: 1,
  reporter: [["list"], ["html", { outputFolder: "playwright-report", open: "never" }]],
  projects: [
    {
      // Draft recovery and checkout retries against a local, migrated Supabase stack (npm run test:browser).
      name: "browser",
      testDir: "./tests/browser",
      timeout: 60_000,
      use: {
        baseURL: "http://127.0.0.1:3000",
        viewport: { width: 320, height: 700 },
        timezoneId: "America/Los_Angeles",
        serviceWorkers: "block",
      },
    },
    {
      // Click-through suite against the public demo (npm run test:e2e).
      name: "e2e",
      testDir: "./tests/e2e",
      testMatch: "*.spec.ts",
      teardown: "e2e reset",
      timeout: 180_000,
      retries: 1,
      expect: { timeout: 20_000 },
      use: E2E_USE,
    },
    {
      // The recorded pitch walkthrough (npm run demo:record). Drives the public demo like the e2e suite,
      // records each phone to demo-output/, and resets the demo data before and after. Runs from the
      // "Demo walkthrough video" workflow (on demand, or when the recorder changes on a demo/** branch).
      name: "walkthrough",
      testDir: "./tests/demo",
      testMatch: "*.spec.ts",
      timeout: 20 * 60_000,
      retries: 0,
      expect: { timeout: 25_000 },
      use: { ...E2E_USE, video: "off", trace: "off", launchOptions: { slowMo: 120 } },
    },
    {
      // Leaves the shared demo on its seed after the e2e project, pass or fail.
      name: "e2e reset",
      testDir: "./tests/e2e",
      testMatch: "reset.teardown.ts",
      timeout: 180_000,
      retries: 1,
      expect: { timeout: 20_000 },
      use: E2E_USE,
    },
  ],
});
