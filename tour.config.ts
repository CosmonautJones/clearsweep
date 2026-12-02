import { defineConfig } from "@playwright/test";

// Screenshot tour of the demo (all roles) and the live site's public pages: npx playwright test -c tour.config.ts
const common = {
  browserName: "chromium" as const,
  baseURL: process.env.E2E_BASE_URL || "https://clearsweep.vercel.app",
  timezoneId: "America/Detroit",
  serviceWorkers: "block" as const,
  actionTimeout: 20_000,
  navigationTimeout: 45_000,
};

export default defineConfig({
  workers: 1,
  testDir: "./tests/tour",
  timeout: 180_000,
  expect: { timeout: 20_000 },
  reporter: [["line"]],
  projects: [
    { name: "phone", use: { ...common, viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true } },
    { name: "desktop", use: { ...common, viewport: { width: 1366, height: 800 } } },
  ],
});
