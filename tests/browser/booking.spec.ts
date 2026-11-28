import { expect, test } from "@playwright/test";

test("a customer can resume a draft and recover a committed checkout", async ({ page }) => {
  // This test resets a seeded fixture. Permit database calls only to the local test stack.
  await page.route(/\/(auth|rest)\/v1\//, route => {
    const host = new URL(route.request().url()).hostname;
    return ["localhost", "127.0.0.1", "[::1]"].includes(host) ? route.continue() : route.abort();
  });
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
  await pay.click();
  await expect(page).toHaveURL(new RegExp(`/customer/jobs/${committedId}$`));
  await expect(page.getByText("Booking deposit", { exact: true })).toHaveCount(1);
  const downloading = page.waitForEvent("download");
  await page.getByRole("link", { name: "Add to calendar" }).click();
  expect((await downloading).suggestedFilename()).toBe(`clearsweep-${committedId}.ics`);
});
