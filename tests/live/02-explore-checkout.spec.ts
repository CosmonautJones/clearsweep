import { test } from "@playwright/test";
import { stripeFrames, toCheckout } from "./flow";
import { login, say, shot } from "./support";

// Walks a booking up to the checkout and stops. Pays nothing.
test("walk to checkout", async ({ page }) => {
  await login(page, "CUSTOMER");
  await toCheckout(page, { far: true, tag: "50" });
  const dlg = page.getByRole("dialog", { name: /Checkout/ });
  console.log("\n=== CHECKOUT\n" + (await dlg.innerText()) + "\n===");
  await shot(page, "51-checkout-saved");
  const diff = dlg.getByText("Use a different card");
  if (await diff.isVisible().catch(() => false)) {
    await diff.click();
    await page.waitForTimeout(6000);
    console.log("\n=== CHECKOUT NEW CARD\n" + (await dlg.innerText()) + "\n===");
    await shot(page, "52-checkout-new-card");
  }
  await stripeFrames(page);
  await say(page, "end");
});
