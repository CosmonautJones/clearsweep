import { defineConfig } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/browser",
  workers: 1,
  timeout: 60_000,
  use: {
    baseURL: "http://127.0.0.1:3000",
    viewport: { width: 320, height: 700 },
    timezoneId: "America/Los_Angeles",
    serviceWorkers: "block",
  },
});
