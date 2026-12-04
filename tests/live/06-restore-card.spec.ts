import { test } from "@playwright/test";
import { fillCard } from "./stripe";
import { login, shot } from "./support";

// Puts the plain test Visa (4242) back as the card on file through Account > Update card.
test("update card back to 4242", async ({ page }) => {
  await login(page, "CUSTOMER");
  await page.locator("header button").last().click();
  await page.getByRole("button", { name: "Update card" }).click();
  await page.waitForTimeout(5000);
  const dlg = page.getByRole("dialog").last();
  console.log("\n=== CARD SHEET\n" + (await dlg.innerText()) + "\n===");
  await fillCard(page, "4242424242424242");
  const box = dlg.getByRole("checkbox");
  if (await box.count()) await box.first().check();
  await shot(page, "80-update-card");
  await dlg.getByRole("button", { name: /Save|Update|Use this card/ }).last().click();
  await page.waitForTimeout(10_000);
  console.log("\n=== AFTER SAVE\n" + (await page.getByRole("dialog").last().innerText().catch(() => "(closed)")).slice(0, 900) + "\n===");
  await shot(page, "81-card-saved");
});
