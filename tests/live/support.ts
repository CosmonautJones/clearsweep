import path from "node:path";
import { expect, type Page } from "@playwright/test";

export type Who = "CUSTOMER" | "CLEANER" | "OWNER";

export async function shot(page: Page, name: string) {
  await page.waitForTimeout(800);
  await page.screenshot({ path: path.join("live-shots", `${name}.png`), fullPage: false });
}

/** Signs in through the real login form. Credentials come from the environment and are never logged. */
export async function login(page: Page, who: Who) {
  const email = process.env[`LIVE_${who}_EMAIL`];
  const password = process.env[`LIVE_${who}_PASSWORD`];
  if (!email || !password) throw new Error(`LIVE_${who}_EMAIL / PASSWORD missing in .env.live-test`);
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  await page.locator('input[name="password"]').fill(password);
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page).toHaveURL(/\/(customer|crew|owner)(\/|$)/, { timeout: 30_000 });
  await expect(page.getByRole("status").filter({ hasText: "Loading ClearSweep" })).toBeHidden({ timeout: 30_000 });
}

/** Visible text of the page, for the log: lets the run be read without screenshots. */
export async function say(page: Page, label: string) {
  const text = (await page.locator("body").innerText()).replace(/\n{2,}/g, "\n").slice(0, 1800);
  console.log(`\n=== ${label} @ ${new URL(page.url()).pathname}\n${text}\n===`);
}
