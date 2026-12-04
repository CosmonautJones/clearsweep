import { test } from "@playwright/test";
import { toCheckout } from "./flow";
import { fillCard, threeDS } from "./stripe";
import { login, say, shot } from "./support";

async function dialogText(page: import("@playwright/test").Page, label: string) {
  const dlg = page.getByRole("dialog", { name: /Checkout/ });
  const t = (await dlg.isVisible().catch(() => false)) ? await dlg.innerText() : "(checkout closed)";
  console.log(`\n=== ${label}\n${t}\n===`);
}

test("declined card, then 3-D Secure fail, then 3-D Secure success, then refund", async ({ page }) => {
  test.setTimeout(420_000);
  await login(page, "CUSTOMER");
  await toCheckout(page, { far: true, tag: "70" });
  const dlg = page.getByRole("dialog", { name: /Checkout/ });
  await dlg.getByRole("radio", { name: "Use a different card" }).check({ force: true });
  await dlg.getByRole("checkbox").check();
  const pay = dlg.getByRole("button", { name: /^Pay deposit|Try again/ });

  await fillCard(page, "4000000000009995");
  await shot(page, "71-new-card-form");
  await pay.click();
  await page.waitForTimeout(10_000);
  await dialogText(page, "AFTER DECLINED CARD");
  await shot(page, "72-declined");

  const retry = dlg.getByRole("button", { name: /Try again/ });
  if (await retry.isVisible().catch(() => false)) { await retry.click(); await page.waitForTimeout(4000); }
  if (await dlg.getByRole("radio", { name: "Use a different card" }).isVisible().catch(() => false))
    await dlg.getByRole("radio", { name: "Use a different card" }).check({ force: true });
  if (await dlg.getByRole("checkbox").isVisible().catch(() => false)) await dlg.getByRole("checkbox").check();
  await fillCard(page, "4000002500003155");
  await dlg.getByRole("button", { name: /^Pay deposit/ }).click();
  await threeDS(page, "fail");
  await page.waitForTimeout(10_000);
  await dialogText(page, "AFTER 3DS FAIL");
  await shot(page, "73-3ds-failed");

  if (await retry.isVisible().catch(() => false)) { await retry.click(); await page.waitForTimeout(4000); }
  if (await dlg.getByRole("radio", { name: "Use a different card" }).isVisible().catch(() => false))
    await dlg.getByRole("radio", { name: "Use a different card" }).check({ force: true });
  if (await dlg.getByRole("checkbox").isVisible().catch(() => false)) await dlg.getByRole("checkbox").check();
  await fillCard(page, "4000002500003155");
  await dlg.getByRole("button", { name: /^Pay deposit/ }).click();
  await threeDS(page, "complete");
  await page.waitForTimeout(14_000);
  await dialogText(page, "AFTER 3DS SUCCESS");
  console.log("URL:", page.url());
  await shot(page, "74-3ds-ok");

  if (/\/customer\/jobs\/[0-9a-f-]{36}/.test(page.url())) {
    await page.getByRole("button", { name: /Cancel clean/ }).click();
    const sheet = page.getByRole("dialog", { name: /Cancel this clean/ });
    await sheet.waitFor();
    await sheet.getByRole("button", { name: /^Cancel clean|^Cancel &/ }).click();
    await page.waitForTimeout(6000);
    await say(page, "after cancel");
  }
});
