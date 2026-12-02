import path from "node:path";
import type { Page } from "@playwright/test";
import { expect, openOwnerJob, openBell, resetDemoData, test } from "../e2e/support/app";

// A screenshot of every main screen, for a visual review. Not part of the pass/fail suite.
const LIVE = process.env.TOUR_LIVE_URL || "https://clearsweep-live.vercel.app";

async function shot(page: Page, name: string) {
  const dir = path.join("tour-shots", test.info().project.name);
  await page.waitForTimeout(700);
  await page.screenshot({ path: path.join(dir, `${name}.png`), fullPage: true });
}

test.beforeAll(async ({ browser }) => resetDemoData(browser));

test("public pages", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: /Try a first clean/ })).toBeVisible();
  await shot(page, "01-demo-landing");
  for (const [p, n] of [["/login", "02-live-login"], ["/signup", "03-live-signup"], ["/forgot-password", "04-live-forgot"], ["/", "05-live-landing"]] as const) {
    await page.goto(LIVE + p);
    await page.waitForLoadState("networkidle");
    await shot(page, n);
  }
});

test("first-time customer", async ({ as }) => {
  const page = await as("sam");
  await shot(page, "10-customer-home-new");
  await page.getByRole("link", { name: /Book my Baseline Deep Clean/ }).click();
  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await page.getByLabel("Service address").fill("410 E Cross St, Ypsilanti, MI");
  await shot(page, "11-book-step1");
  const next = page.getByRole("button", { name: "Continue", exact: true });
  await next.click();
  await expect(page.getByText("Step 2 of 4")).toBeVisible();
  await shot(page, "12-book-step2");
  await next.click();
  await expect(page.getByText("Step 3 of 4")).toBeVisible();
  await page.getByRole("button", { name: "Kitchen", exact: true }).click();
  await page.getByRole("button", { name: /Use sample photos/ }).click();
  await expect(page.getByRole("img", { name: "Overview of Kitchen" })).toBeVisible();
  await shot(page, "13-book-step3");
  await next.click();
  await expect(page.getByText("Step 4 of 4")).toBeVisible();
  await shot(page, "14-book-step4");
  await page.getByRole("button", { name: /^Continue ·/ }).click();
  await expect(page.getByRole("dialog", { name: /Checkout/ })).toBeVisible();
  await shot(page, "15-checkout");
  await page.getByRole("dialog", { name: /Checkout/ }).getByRole("button", { name: "Close" }).click();
  await page.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "My Cleans" })).toBeVisible();
  await shot(page, "16-my-cleans-empty");
  await page.getByRole("button", { name: /^Account|^Open account|TJ|S$/ }).first().click().catch(() => {});
  await shot(page, "17-account-sheet");
});

test("subscriber", async ({ as }) => {
  const page = await as("alex");
  await expect(page.getByRole("heading", { name: "Your regular visits" })).toBeVisible();
  await shot(page, "20-customer-home-subscriber");
  await page.getByRole("link", { name: /Cleaning live/ }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Cleaning in Progress" })).toBeVisible();
  await shot(page, "21-tracker-live");
  await page.getByRole("button", { name: /^Chat with Jordan Lee/ }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await shot(page, "22-chat");
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await page.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "My Cleans" })).toBeVisible();
  await shot(page, "23-my-cleans");
});

test("cleaner", async ({ as }) => {
  const page = await as("jordan");
  await expect(page.getByRole("heading", { name: /offers? near you$/ })).toBeVisible();
  await shot(page, "30-crew-radar");
  await page.getByRole("button", { name: "Details" }).first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await shot(page, "31-crew-offer-details");
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await page.getByRole("navigation").getByRole("link", { name: "My Jobs" }).click();
  await expect(page.getByRole("heading", { level: 1, name: "My Jobs" })).toBeVisible();
  await shot(page, "32-crew-my-jobs");
  await page.getByRole("link", { name: /Cleaning in Progress/ }).click();
  await expect(page.getByRole("heading", { level: 2, name: "Room checklist" })).toBeVisible();
  await shot(page, "33-crew-job-in-progress");
  await page.getByRole("navigation").getByRole("link", { name: "Earnings" }).click();
  await expect(page).toHaveURL(/\/crew\/earnings$/);
  await expect(page.getByRole("status").filter({ hasText: "Loading ClearSweep" })).toBeHidden();
  await shot(page, "34-crew-earnings");
});

test("owner", async ({ as }) => {
  const page = await as("owner");
  await shot(page, "40-owner-overview");
  await page.getByRole("link", { name: "Pricing", exact: true }).click();
  await expect(page.getByRole("spinbutton", { name: /^Deep clean base/ })).toBeVisible();
  await shot(page, "41-owner-pricing");
  await page.getByRole("link", { name: "Hubs", exact: true }).click();
  await expect(page.getByText("Ypsilanti").first()).toBeVisible();
  await shot(page, "42-owner-hubs");
  await page.getByRole("link", { name: "Crew", exact: true }).click();
  await expect(page.getByRole("listitem").filter({ hasText: "Jordan Lee" })).toBeVisible();
  await shot(page, "43-owner-crew");
  await openOwnerJob(page, "Dev Patel");
  await shot(page, "45-owner-job-sheet");
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await shot(page, "44-owner-jobs");
  const bell = await openBell(page);
  await shot(page, "46-notifications");
  await bell.getByRole("button", { name: "Close" }).click();
});
