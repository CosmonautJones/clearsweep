import path from "node:path";
import { test, type Page } from "@playwright/test";

// Read-only tour of the DEMO site after the six-month simulation. Never resets demo data.
const BASE = "https://clearsweep.vercel.app";
test.use({ baseURL: BASE });

async function settle(page: Page, label: string) {
  const t0 = Date.now();
  await page.waitForLoadState("networkidle", { timeout: 45_000 }).catch(() => {});
  await page.waitForTimeout(1200);
  const ms = Date.now() - t0;
  const body = page.locator("body");
  const text = (await body.innerText()).replace(/\n{2,}/g, "\n");
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const nodes = await page.evaluate(() => document.querySelectorAll("*").length);
  console.log(`\n=== ${label} @ ${new URL(page.url()).pathname} | settle ${ms} ms | page height ${height}px | ${nodes} elements | ${text.length} chars\n${text.slice(0, 1500)}\n===`);
  await page.screenshot({ path: path.join("live-shots", `demo-${label.replace(/\W+/g, "-")}.png`) });
}

async function seat(page: Page, name: RegExp) {
  await page.goto("/");
  await page.getByRole("button", { name }).click();
  await page.waitForURL(/\/(customer|crew|owner)/, { timeout: 45_000 });
}

test("owner with six months of data", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
  await seat(page, /Continue as Business Owner/);
  await settle(page, "owner overview");
  for (const name of ["Pricing", "Hubs", "Crew", "Jobs"]) {
    await page.getByRole("navigation").getByRole("link", { name }).click();
    await settle(page, `owner ${name}`);
  }
  await page.locator("header button").nth(-2).click().catch(() => {});
  await settle(page, "owner bell");
  console.log("OWNER ERRORS:", JSON.stringify([...new Set(errors)].slice(0, 12)));
});

test("cleaner with six months of data", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
  await seat(page, /Continue as Cleaning Crew/);
  await settle(page, "crew radar");
  for (const name of ["My Jobs", "Earnings"]) {
    await page.getByRole("navigation").getByRole("link", { name }).click();
    await settle(page, `crew ${name}`);
  }
  console.log("CREW ERRORS:", JSON.stringify([...new Set(errors)].slice(0, 12)));
});

test("customer seat still works", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  await seat(page, /Continue as Customer/);
  await settle(page, "customer home");
  await page.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
  await settle(page, "customer cleans");
  console.log("CUSTOMER ERRORS:", JSON.stringify(errors.slice(0, 12)));
});
