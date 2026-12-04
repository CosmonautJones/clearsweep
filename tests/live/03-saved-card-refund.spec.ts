import { expect, test } from "@playwright/test";
import { toCheckout } from "./flow";
import { login, say, shot } from "./support";

// Pay the deposit with the card on file (double-tapped), then cancel more than 48 h ahead for a refund.
test("saved card, double tap, cancel for refund", async ({ page }) => {
  await login(page, "CUSTOMER");
  await toCheckout(page, { far: true, tag: "60" });
  const dlg = page.getByRole("dialog", { name: /Checkout/ });
  await expect(dlg.getByRole("radio", { name: /Pay with Visa/ })).toBeChecked();
  await dlg.getByRole("checkbox").check();
  const pay = dlg.getByRole("button", { name: /^Pay deposit/ });
  await expect(pay).toBeEnabled();
  await pay.dblclick();
  await page.waitForTimeout(12_000);
  await say(page, "after pay");
  await shot(page, "61-after-pay");
  const done = page.getByRole("dialog").getByRole("button", { name: /View|Done|See|Track|Open/ }).first();
  if (await done.isVisible().catch(() => false)) {
    console.log("receipt button:", await done.innerText());
    await done.click();
    await page.waitForTimeout(3000);
  }
  await say(page, "job page?");
  console.log("JOB URL:", page.url());
  await shot(page, "62-job");
  await page.getByRole("button", { name: /Cancel clean/ }).click();
  const sheet = page.getByRole("dialog", { name: /Cancel this clean/ });
  await sheet.waitFor();
  console.log("\n=== CANCEL SHEET\n" + (await sheet.innerText()) + "\n===");
  await shot(page, "63-cancel-sheet");
  await sheet.getByRole("button", { name: /^Cancel clean|^Cancel &/ }).click();
  await page.waitForTimeout(6000);
  await say(page, "after cancel");
  await shot(page, "64-cancelled");
});
