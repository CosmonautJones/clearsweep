import type { Frame, Page } from "@playwright/test";

async function frameWith(page: Page, selector: string, ms = 40_000): Promise<Frame> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    for (const f of page.frames()) {
      if ((await f.locator(selector).count().catch(() => 0)) > 0) return f;
    }
    await page.waitForTimeout(500);
  }
  throw new Error(`no frame with ${selector}`);
}

/** Types a Stripe test card into the Payment Element. */
export async function fillCard(page: Page, number: string) {
  const f = await frameWith(page, 'input[name="number"]');
  console.log("PAYMENT FORM:", (await f.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 260));
  await f.locator('input[name="number"]').fill(number);
  await f.locator('input[name="expiry"]').fill("12 / 34");
  await f.locator('input[name="cvc"]').fill("123");
  const zip = f.locator('input[name="postalCode"]');
  if (await zip.count()) await zip.fill("48197");
}

/** Answers Stripe's test 3-D Secure challenge and waits for it to go away. */
export async function threeDS(page: Page, how: "complete" | "fail") {
  const name = how === "complete" ? /^complete$/i : /^fail$/i;
  const until = Date.now() + 60_000;
  let clicked = false;
  while (Date.now() < until && !clicked) {
    for (const f of page.frames()) {
      const b = f.getByRole("button", { name });
      if ((await b.count().catch(() => 0)) > 0 && (await b.first().isVisible().catch(() => false))) {
        const box = await b.first().boundingBox(); if (!box) continue; const x = box.x + box.width / 2, y = box.y + box.height / 2; await page.touchscreen.tap(x, y); await page.waitForTimeout(2500); if (await b.first().isVisible().catch(() => false)) { await page.mouse.click(x, y); await page.waitForTimeout(2500); } if (await b.first().isVisible().catch(() => false)) { await b.first().evaluate((el) => (el as HTMLElement).click()); await page.waitForTimeout(2500); } if (await b.first().isVisible().catch(() => false)) continue;
        clicked = true;
        break;
      }
    }
    if (!clicked) await page.waitForTimeout(500);
  }
  if (!clicked) throw new Error("3-D Secure challenge never appeared");
  console.log("3DS:", how, "clicked");
}
