import { expect, test } from "@playwright/test";
import { login, say, shot } from "./support";

// Read-only look at every role on the live site. Changes nothing.

test("version and signed-out pages", async ({ page }) => {
  await page.goto("/");
  await say(page, "landing");
  await shot(page, "00-landing");
  await page.goto("/signup");
  await say(page, "signup");
  await shot(page, "01-signup");
});

test("customer screens", async ({ page }) => {
  await login(page, "CUSTOMER");
  await say(page, "customer home");
  await shot(page, "10-customer-home");
  await page.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
  await page.waitForTimeout(1500);
  await say(page, "my cleans");
  await shot(page, "11-my-cleans");
  await page.getByRole("navigation").getByRole("link", { name: /^Book/ }).click();
  await page.waitForTimeout(2500);
  await say(page, "book step");
  await shot(page, "12-book");
  // account sheet: the avatar button is the last button in the header
  await page.locator("header button").last().click();
  await page.waitForTimeout(1200);
  await say(page, "account sheet");
  await shot(page, "13-account");
});

test("cleaner screens", async ({ page }) => {
  await login(page, "CLEANER");
  await say(page, "crew home");
  await shot(page, "20-crew-radar");
  for (const name of ["My Jobs", "Earnings"]) {
    await page.getByRole("navigation").getByRole("link", { name }).click();
    await page.waitForTimeout(1500);
    await say(page, `crew ${name}`);
    await shot(page, `21-crew-${name.replace(/\s/g, "").toLowerCase()}`);
  }
});

test("owner screens", async ({ page }) => {
  await login(page, "OWNER");
  await expect(page.getByRole("heading", { level: 1, name: "Business overview" })).toBeVisible();
  await say(page, "owner overview");
  await shot(page, "30-owner-overview");
  for (const name of ["Pricing", "Hubs", "Crew", "Jobs"]) {
    await page.getByRole("navigation").getByRole("link", { name }).click();
    await page.waitForTimeout(2000);
    await say(page, `owner ${name}`);
    await shot(page, `31-owner-${name.toLowerCase()}`);
  }
});
