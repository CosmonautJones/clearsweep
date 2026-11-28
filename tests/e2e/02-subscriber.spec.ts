import { amount, expect, expectNoHorizontalOverflow, fastVerify, resetDemoData, test, tile, usd, walkThroughRoom } from "./support/app";
import type { Page } from "@playwright/test";

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }) => resetDemoData(browser));

/** Jordan's seeded clean for Alex, from My Jobs. */
async function openAlexJobAsCrew(crew: Page) {
  await crew.getByRole("navigation").getByRole("link", { name: "My Jobs" }).click();
  await crew.getByRole("link", { name: /Alex Rivera/ }).filter({ hasNotText: "Completed" }).click();
  await expect(crew.getByRole("heading", { level: 1, name: "Alex Rivera" })).toBeVisible();
}

/** Alex's clean that is waiting for a walk-through, from My Cleans. */
async function openReviewAsAlex(alex: Page) {
  await alex.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
  await expect(alex.getByRole("heading", { name: "Needs your review · 1" })).toBeVisible();
  await alex.getByRole("link", { name: /Walk-through ready: review & approve/ }).click();
  await expect(alex.getByText("Walk through your home")).toBeVisible();
}

test.describe("Alex, a Plus subscriber", () => {
  test("sets, changes, pauses and resumes regular visits", async ({ as }) => {
    const page = await as("alex");
    await expect(page.getByRole("heading", { name: "Your regular visits" })).toBeVisible();
    // Seeded preference.
    await expect(page.getByText("Every 2 weeks on Tuesday mornings (8–11 AM)")).toBeVisible();

    const days = page.getByRole("group", { name: "Day of the week" });
    const windows = page.getByRole("group", { name: "Arrival window" });

    // Set a new day and window.
    await page.getByRole("button", { name: "Change", exact: true }).click();
    await expect(days.getByRole("button", { name: "Tuesday" })).toHaveAttribute("aria-pressed", "true");
    await days.getByRole("button", { name: "Thursday" }).click();
    await windows.getByRole("button", { name: /^Afternoon/ }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Saved. We'll schedule your visits around this." })).toBeVisible();
    await expect(page.getByText("Every 2 weeks on Thursday afternoons (2–5 PM)")).toBeVisible();

    // Change it again; it survives a reload.
    await page.getByRole("button", { name: "Change", exact: true }).click();
    await days.getByRole("button", { name: "Monday" }).click();
    await windows.getByRole("button", { name: /^Evening/ }).click();
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByText("Every 2 weeks on Monday evenings (5–8 PM)")).toBeVisible();
    await page.reload();
    await expect(page.getByText("Every 2 weeks on Monday evenings (5–8 PM)")).toBeVisible();

    // Pause, then resume.
    await page.getByRole("button", { name: "Pause", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Paused. Resume whenever you're ready." })).toBeVisible();
    await expect(page.getByText("Paused", { exact: true })).toBeVisible();
    await expect(page.getByText("No new visits are scheduled while you're paused. Anything already booked stays booked.")).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: "Resume", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Welcome back. Your visits are on again." })).toBeVisible();
    await expect(page.getByText("Paused", { exact: true })).toBeHidden();
    await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  });

  test("flags a room for a touch-up in the walk-through", async ({ as }) => {
    const crew = await as("jordan");
    await openAlexJobAsCrew(crew);
    await fastVerify(crew);
    await crew.getByRole("button", { name: /^Submit/ }).click();
    await expect(crew.getByRole("dialog", { name: "Submitted for walk-through!" })).toBeVisible();

    const alex = await as("alex");
    await expect(alex.getByText("Your walk-through is ready")).toBeVisible();
    await openReviewAsAlex(alex);
    await expectNoHorizontalOverflow(alex);

    const bath = walkThroughRoom(alex, "Main Bath");
    await bath.getByRole("button", { name: "Needs touch-up" }).click();
    await bath.getByLabel("Touch-up note for Main Bath").fill("Streaks on the mirror");
    await alex.getByRole("button", { name: "Request touch-up (1 room)" }).click();

    await expect(alex.getByRole("heading", { level: 2, name: "Touch-up in Progress" })).toBeVisible();
    await expect(alex.getByText("Touch-up in progress", { exact: true })).toBeVisible();
    await expect(alex.getByText(/Your crew is re-doing 1 room/)).toBeVisible();
    await expect(alex.getByText("Touch-up requested: Streaks on the mirror")).toBeVisible();

    // The cleaner sees which room and why.
    await crew.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await expect(crew.getByText("The customer flagged 1 room in the walk-through.", { exact: false })).toBeVisible();
    await crew.getByRole("button", { name: /Main Bath Touch-up/ }).click();
    await expect(crew.getByText("“Streaks on the mirror”")).toBeVisible();
    await expect(crew.getByRole("button", { name: /^Resubmit/ })).toBeDisabled();
  });

  test("approves the walk-through and sees the balance charged", async ({ as }) => {
    const crew = await as("jordan");
    await openAlexJobAsCrew(crew);
    await fastVerify(crew);
    await crew.getByRole("button", { name: /^Resubmit/ }).click();
    await expect(crew.getByRole("dialog", { name: "Touch-up submitted!" })).toBeVisible();
    await crew.getByRole("dialog").getByRole("button", { name: "Close" }).click();

    const alex = await as("alex");
    await openReviewAsAlex(alex);
    const total = amount(await tile(alex, "Total").innerText());
    const deposit = amount(await tile(alex, "Deposit").innerText());
    const balance = amount(await tile(alex, "Balance").innerText());
    expect(balance).toBeGreaterThan(0);
    expect(deposit + balance).toBeCloseTo(total, 2);
    await expect(alex.getByText(`Deposit ${usd(deposit)} already paid`)).toBeVisible();

    await alex.getByRole("button", { name: `Approve & pay balance ${usd(balance)}` }).click();

    await expect(alex.getByText("Approved. Thanks!")).toBeVisible();
    await expect(alex.getByText(`Balance of ${usd(balance)} charged.`)).toBeVisible();
    await expect(alex.getByRole("heading", { level: 2, name: "Completed" })).toBeVisible();
    await expect(tile(alex, "Balance paid")).toHaveText(usd(balance));
    const charge = alex.getByRole("listitem").filter({ hasText: "Balance after walk-through" });
    await expect(charge).toHaveCount(1);
    await expect(charge).toContainText(usd(balance));
    await expect(alex.getByRole("button", { name: /Approve/ })).toBeHidden();

    // The cleaner's payout is released.
    await expect(crew.getByText("Walk-through approved — payout released.")).toBeVisible();
  });
});
