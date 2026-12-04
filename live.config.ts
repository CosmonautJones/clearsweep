import fs from "node:fs";
import { defineConfig } from "@playwright/test";

// Live-site checks. Logins come from .env.live-test (git-ignored); values are never printed.
for (const line of fs.readFileSync(".env.live-test", "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

export default defineConfig({
  testDir: "./tests/live",
  workers: 1,
  timeout: 180_000,
  reporter: [["list"]],
  use: {
    browserName: "chromium",
    baseURL: process.env.LIVE_URL || "https://clearsweep-live.vercel.app",
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    timezoneId: "America/Detroit",
    serviceWorkers: "block",
    actionTimeout: 20_000,
    navigationTimeout: 45_000,
    trace: "off",
    screenshot: "off",
  },
});
