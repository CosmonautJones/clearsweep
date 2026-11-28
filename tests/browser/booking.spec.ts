import { expect, test } from "@playwright/test";

test.beforeEach(async ({ page }) => {
  // This test resets a seeded fixture. Permit database calls only to the local test stack.
  await page.route(/\/(auth|rest)\/v1\//, route => {
    const host = new URL(route.request().url()).hostname;
    return ["localhost", "127.0.0.1", "[::1]"].includes(host) ? route.continue() : route.abort();
  });
});

for (const edited of [false, true]) {
  const scenario = edited ? "edits after a lost response open the original receipt" : "a customer can resume a draft and retry a committed checkout";
  test(scenario, async ({ page }) => {
    await page.goto("/");
    await page.getByRole("button", { name: /Try a first clean/ }).click();
    await page.getByRole("button", { name: "Demo menu" }).click();
    const menu = page.getByRole("dialog", { name: "Demo settings" });
    await menu.getByRole("button", { name: "Reset demo data" }).click();
    await menu.getByRole("button", { name: "Yes, reset" }).click();
    await page.getByRole("link", { name: /Book my Baseline/ }).click();
    await page.getByLabel("Service address").fill("410 E Cross St, Ypsilanti, MI");
    const next = page.getByRole("button", { name: "Continue", exact: true });
    await next.click();
    await next.click();
    await page.getByRole("button", { name: "Kitchen", exact: true }).click();
    await page.getByRole("button", { name: /Use sample photos/ }).click();
    await next.click();
    await page.reload();
    await expect(page.getByText("Eastern time")).toBeVisible();
    await page.getByRole("button", { name: /Continue ·/ }).click();

    let committedId: string | undefined;
    await page.route("**/rest/v1/rpc/confirm_clean", async route => {
      const response = await route.fetch();
      expect(response.ok()).toBeTruthy();
      committedId = await response.json();
      // The database committed, but the customer never received the response.
      await route.abort("failed");
    }, { times: 1 });
    const checkout = page.getByRole("dialog", { name: /Checkout/ });
    const pay = checkout.getByRole("button", { name: /Pay deposit/ });
    await pay.click();
    await expect(checkout.getByRole("alert")).toBeVisible();
    if (edited) {
      await checkout.getByRole("button", { name: "Close" }).click();
      await page.getByRole("button", { name: /Morning|Midday|Afternoon|Evening/ })
        .and(page.locator('[aria-pressed="false"]:enabled')).last().click();
      await page.getByRole("button", { name: /Continue ·/ }).click();
      await pay.click();
      await expect(page.getByRole("heading", { name: "Your earlier booking is confirmed" })).toBeVisible();
      await page.getByRole("link", { name: "View booking" }).click();
    } else {
      await pay.click();
    }
    await expect(page).toHaveURL(new RegExp(`/customer/jobs/${committedId}$`));
    await expect(page.getByText("Booking deposit", { exact: true })).toHaveCount(1);
    const downloading = page.waitForEvent("download");
    await page.getByRole("link", { name: "Add to calendar" }).click();
    expect((await downloading).suggestedFilename()).toBe(`clearsweep-${committedId}.ics`);
  });
}

test("a lost response on the final credit still recovers the booked clean after reload", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /Continue as Customer/ }).click();
  await page.getByRole("button", { name: "Demo menu" }).click();
  const menu = page.getByRole("dialog", { name: "Demo settings" });
  await menu.getByRole("button", { name: "Reset demo data" }).click();
  await menu.getByRole("button", { name: "Yes, reset" }).click();

  // Alex starts with two credits. Use both through the normal customer workflow.
  for (const last of [false, true]) {
    await page.getByRole("link", { name: "Use a deep-clean credit" }).click();
    const next = page.getByRole("button", { name: "Continue", exact: true });
    await next.click();
    await page.getByRole("button", { name: /Use sample photos/ }).click();
    await next.click();
    await page.getByRole("button", { name: /Continue to confirm/ }).click();
    let committedId: string | undefined;
    if (last) {
      await page.route("**/rest/v1/rpc/confirm_clean", async route => {
        const response = await route.fetch();
        expect(response.ok()).toBeTruthy();
        committedId = await response.json();
        await route.abort("failed");
      }, { times: 1 });
    }
    const checkout = page.getByRole("dialog", { name: /Checkout/ });
    await checkout.getByRole("button", { name: "Confirm clean" }).click();
    if (last) {
      await expect(checkout.getByRole("alert")).toBeVisible();
      const lookup = (url: URL) => url.pathname.endsWith("/jobs") && url.searchParams.has("booking_request_id");
      await page.route(lookup,
        route => route.fulfill({ status: 500, contentType: "application/json", body: '{"message":"Temporarily unavailable"}' }));
      await page.reload();
      await expect(page.getByRole("heading", { name: "Check your last booking" })).toBeVisible();
      await page.unroute(lookup);
      await page.getByRole("button", { name: "Check again" }).click();
      await expect(page).toHaveURL(new RegExp(`/customer/jobs/${committedId}$`));
    } else {
      await expect(page).toHaveURL(/\/customer\/jobs\//);
      await page.getByRole("link", { name: "Home", exact: true }).click();
    }
  }
});
