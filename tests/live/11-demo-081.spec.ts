import path from "node:path";
import { expect, test, type Page } from "@playwright/test";

// 0.8.1 on the DEMO site with six months of data. Read-only: never resets, never books.
test.use({ baseURL: "https://clearsweep.vercel.app" });

async function info(page: Page, label: string, chars = 900) {
  await page.waitForLoadState("networkidle", { timeout: 45_000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const text = (await page.locator("body").innerText()).replace(/\n{2,}/g, "\n");
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  const nodes = await page.evaluate(() => document.querySelectorAll("*").length);
  console.log(`\n=== ${label} @ ${new URL(page.url()).pathname}${new URL(page.url()).search} | height ${height}px | ${nodes} elements\n${text.slice(0, chars)}\n===`);
  await page.screenshot({ path: path.join("live-shots", `d81-${label.replace(/\W+/g, "-")}.png`) });
}

async function seat(page: Page, name: RegExp) {
  await page.goto("/");
  await page.getByRole("button", { name }).click();
  await page.waitForURL(/\/(customer|crew|owner)/, { timeout: 45_000 });
}

test("owner jobs: paged, search, load more", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text().slice(0, 200)); });
  await seat(page, /Continue as Business Owner/);
  await info(page, "overview", 300);
  await page.getByRole("navigation").getByRole("link", { name: "Jobs" }).click();
  await info(page, "jobs first page", 1400);
  const more = page.getByRole("button", { name: /Load more/ });
  if (await more.isVisible().catch(() => false)) { await more.click(); await info(page, "jobs after load more", 200); }
  const search = page.getByRole("searchbox").or(page.locator('input[type="search"]')).first();
  await search.fill("Bellamy");
  await info(page, "jobs search Bellamy", 900);
  await search.fill("zzzz-no-such");
  await info(page, "jobs search empty", 500);
  console.log("OWNER ERRORS:", JSON.stringify([...new Set(errors)].slice(0, 10)));
});

test("view the demo as simulated people", async ({ page }) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(String(e).slice(0, 200)));
  await seat(page, /Continue as Business Owner/);
  await page.getByRole("button", { name: /^Switch demo role/ }).click();
  await page.waitForTimeout(2500);
  const menu = page.getByRole("menu");
  console.log("\n=== ROLE MENU\n" + (await menu.innerText()) + "\n===");
  await page.screenshot({ path: path.join("live-shots", "d81-role-menu.png") });
  const items = menu.getByRole("menuitemradio").or(menu.getByRole("menuitem"));
  const names = await items.allInnerTexts();
  const cleanerIdx = names.findIndex((n) => /Cleaner ·/.test(n));
  expect(cleanerIdx, "a simulated cleaner is offered").toBeGreaterThanOrEqual(0);
  await items.nth(cleanerIdx).click();
  await page.waitForURL(/\/crew/, { timeout: 45_000 });
  await info(page, "sim cleaner radar", 700);
  for (const name of ["My Jobs", "Earnings"]) {
    await page.getByRole("navigation").getByRole("link", { name }).click();
    await info(page, `sim cleaner ${name}`, 1100);
  }
  await page.getByRole("button", { name: /^Switch demo role/ }).click();
  await page.waitForTimeout(2000);
  const names2 = await items.allInnerTexts();
  const custIdx = names2.findIndex((n) => /plan member|Customer ·/.test(n) && /clean/.test(n));
  expect(custIdx, "a simulated customer is offered").toBeGreaterThanOrEqual(0);
  await items.nth(custIdx).click();
  await page.waitForURL(/\/customer/, { timeout: 45_000 });
  await info(page, "sim customer home", 900);
  await page.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
  await info(page, "sim customer cleans", 1100);
  console.log("CAST ERRORS:", JSON.stringify([...new Set(errors)].slice(0, 10)));
});
