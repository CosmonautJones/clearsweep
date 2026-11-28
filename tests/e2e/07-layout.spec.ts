import { expect, expectNoHorizontalOverflow, openBell, openOwnerJob, resetDemoData, test } from "./support/app";

test.beforeAll(async ({ browser }) => resetDemoData(browser));

/**
 * Every screen the suite visits, checked for sideways scrolling at 390px and at 320px. (The
 * flow specs repeat the check on whatever page each person ends up on, and at the screens that
 * only appear mid-flow.)
 */
test.describe("Layout guard: no horizontal overflow at 390px and 320px", () => {
  test("landing page", async ({ page }) => {
    await page.goto("/");
    await expect(page.getByRole("button", { name: /Try a first clean/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test("first-time customer: home, every booking step, checkout, My Cleans", async ({ as }) => {
    const page = await as("sam");
    await expectNoHorizontalOverflow(page);

    await page.getByRole("link", { name: /Book my Baseline Deep Clean/ }).click();
    await expect(page.getByText("Step 1 of 4")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByLabel("Service address").fill("410 E Cross St, Ypsilanti, MI");
    const next = page.getByRole("button", { name: "Continue", exact: true });
    await next.click();
    await expect(page.getByText("Step 2 of 4")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await next.click();
    await expect(page.getByText("Step 3 of 4")).toBeVisible();
    await page.getByRole("button", { name: "Kitchen", exact: true }).click();
    await page.getByRole("button", { name: /Use sample photos/ }).click();
    await expect(page.getByRole("img", { name: "Overview of Kitchen" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await next.click();
    await expect(page.getByText("Step 4 of 4")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: /^Continue ·/ }).click();
    await expect(page.getByRole("dialog", { name: /Checkout/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("dialog", { name: /Checkout/ }).getByRole("button", { name: "Close" }).click();

    await page.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "My Cleans" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test("subscriber: home, tracker, chat, My Cleans, booking a one-time clean", async ({ as }) => {
    const page = await as("alex");
    await expect(page.getByRole("heading", { name: "Your regular visits" })).toBeVisible();
    await page.getByRole("button", { name: "Change", exact: true }).click();
    await expectNoHorizontalOverflow(page);

    await page.getByRole("link", { name: /Cleaning live/ }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Cleaning in Progress" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: "Compare to baseline" }).click();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: /^Chat with Jordan Lee/ }).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();

    await page.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "My Cleans" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.getByRole("link", { name: "Home", exact: true }).click();
    await page.getByRole("link", { name: /^One-time clean/ }).click();
    await expect(page.getByText(/^Step 1 of \d/)).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });

  test("cleaner: radar, offer details, My Jobs, a job in progress, scope sheet, earnings", async ({ as }) => {
    const page = await as("jordan");
    await expect(page.getByRole("heading", { name: /offers? near you$/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: "Details" }).first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();

    await page.getByRole("navigation").getByRole("link", { name: "My Jobs" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "My Jobs" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.getByRole("link", { name: /Cleaning in Progress/ }).click();
    await expect(page.getByRole("heading", { level: 2, name: "Room checklist" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: /^Request scope/i }).click();
    await expect(page.getByRole("dialog", { name: "Request scope adjustment" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();

    await page.getByRole("navigation").getByRole("link", { name: "Earnings" }).click();
    await expect(page).toHaveURL(/\/crew\/earnings$/);
    await expect(page.getByRole("status").filter({ hasText: "Loading ClearSweep" })).toBeHidden();
    await expectNoHorizontalOverflow(page);
  });

  test("owner: overview, pricing, hubs, crew, jobs, job sheet and its sheets, bell, demo menu", async ({ as }) => {
    const page = await as("owner");
    await expectNoHorizontalOverflow(page);

    await page.getByRole("link", { name: "Pricing", exact: true }).click();
    await expect(page.getByRole("spinbutton", { name: /^Deep clean base/ })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    // The sticky save bar only shows with an unsaved edit.
    const base = page.getByRole("spinbutton", { name: /^Deep clean base/ });
    const original = await base.inputValue();
    await base.fill(String(Number(original) + 5));
    await expect(page.getByRole("button", { name: "Save rates" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: "Undo changes" }).click();
    await expect(base).toHaveValue(original);

    await page.getByRole("link", { name: "Hubs", exact: true }).click();
    await expect(page).toHaveURL(/\/owner\/hubs$/);
    await expect(page.getByText("Ypsilanti").first()).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await page.getByRole("link", { name: "Crew", exact: true }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "Jordan Lee" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    const manage = await openOwnerJob(page, "Dev Patel");
    await expectNoHorizontalOverflow(page);
    for (const [row, sheet] of [
      [/^Assign a cleaner/, "Assign a cleaner"],
      [/^Reschedule/, "Reschedule this clean"],
      [/^Cancel this clean/, "Cancel this clean?"],
    ] as const) {
      await manage.getByRole("button", { name: row }).click();
      await expect(page.getByRole("dialog", { name: sheet })).toBeVisible();
      await expectNoHorizontalOverflow(page);
      await page.getByRole("dialog", { name: sheet }).getByRole("button", { name: "Close" }).click();
    }
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();

    const bell = await openBell(page);
    await expectNoHorizontalOverflow(page);
    await bell.getByRole("button", { name: "Close" }).click();
    await page.getByRole("button", { name: "Demo menu" }).click();
    await expect(page.getByRole("dialog", { name: "Demo settings" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
  });
});
