import { test } from "@playwright/test";
import { toCheckout } from "./flow";
import { fillCard } from "./stripe";
import { login, shot } from "./support";

// How long does a declined card take to come back, and what does the screen say meanwhile?
test("declined card timing", async ({ page }) => {
  const calls: string[] = [];
  page.on("response", (r) => { if (/\/api\/(checkout|payments)\//.test(r.url())) calls.push(`${r.status()} ${new URL(r.url()).pathname}`); });
  page.on("console", (m) => { if (m.type() === "error") calls.push("console: " + m.text().slice(0, 160)); });
  await login(page, "CUSTOMER");
  await toCheckout(page, { far: true, tag: "90" });
  const dlg = page.getByRole("dialog", { name: /Checkout/ });
  await dlg.getByRole("radio", { name: "Use a different card" }).check({ force: true });
  await dlg.getByRole("checkbox").check();
  await fillCard(page, "4000000000009995");
  const t0 = Date.now();
  await dlg.getByRole("button", { name: /^Pay deposit/ }).click();
  for (let i = 0; i < 20; i++) {
    await page.waitForTimeout(3000);
    const open = await dlg.isVisible().catch(() => false);
    const t = open ? (await dlg.innerText()).split("\n").slice(-6).join(" | ") : "(checkout closed) " + new URL(page.url()).pathname;
    console.log(`t+${Math.round((Date.now() - t0) / 1000)}s: ${t}`);
    if (!open || !/Processing/.test(t)) break;
  }
  console.log("CALLS:", JSON.stringify(calls));
  await shot(page, "91-decline-timing");
});
