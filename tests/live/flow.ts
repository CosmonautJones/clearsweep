import { expect, type Page } from "@playwright/test";
import { say, shot } from "./support";

/** Books a plan maintenance clean up to the open checkout sheet. `far` picks a day well beyond 48 hours. */
export async function toCheckout(page: Page, opts: { far?: boolean; tag: string }) {
  await page.getByRole("navigation").getByRole("link", { name: /^Book/ }).click();
  await page.getByText(/Step 1 of/).waitFor();
  await page.getByText("Address confirmed").waitFor({ timeout: 40_000 });
  await page.waitForTimeout(1500);
  const next = page.getByRole("button", { name: "Continue", exact: true });
  await next.click();
  await page.getByText(/Step 2 of/).waitFor();
  const png = await page.screenshot();
  for (const room of ["Kitchen", "Bathroom"]) {
    const input = page
      .getByText(`Overview of ${room}`, { exact: true })
      .locator("xpath=ancestor::*[.//input[@type='file']][1]//input[@type='file']")
      .first();
    await input.setInputFiles({ name: `${room}.png`, mimeType: "image/png", buffer: png });
  }
  await expect(next).toBeEnabled({ timeout: 60_000 });
  await next.click();
  await page.getByText(/Step 3 of/).waitFor();
  await page.waitForTimeout(1500);
  if (opts.far) {
    await page.getByRole("button", { name: /More dates/ }).click();
    const cal = page.getByRole("dialog", { name: "Pick a date" });
    await cal.waitFor();
    await shot(page, `${opts.tag}-calendar`);
    const days = cal.locator('[role="gridcell"] button:not([disabled]), button[role="gridcell"]:not([disabled])');
    const n = await days.count();
    console.log("calendar enabled days this month:", n);
    await days.nth(Math.min(12, n - 1)).click();
    await page.waitForTimeout(1200);
  }
  await say(page, `${opts.tag} step 3`);
  await shot(page, `${opts.tag}-step3`);
  await page.getByRole("button", { name: /due today|Continue to confirm/ }).click();
  await page.getByRole("dialog", { name: /Checkout/ }).waitFor();
  await page.waitForTimeout(5000);
}

export async function stripeFrames(page: Page) {
  for (const f of page.frames()) {
    if (!/stripe/.test(f.url())) continue;
    const t = (await f.locator("body").innerText().catch(() => "")).replace(/\s+/g, " ").slice(0, 400);
    if (t) console.log("STRIPE FRAME:", t);
  }
}
