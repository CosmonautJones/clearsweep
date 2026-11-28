import { amount, bookBaseline, expect, expectNoHorizontalOverflow, fastVerify, offerCard, resetDemoData, test, tile, topSheet, usd, type Booking } from "./support/app";
import type { Page } from "@playwright/test";

const ADDRESS = "410 E Cross St, Ypsilanti, MI";
const ENTRY_NOTE = "Back door code 7719. Cat hides under the bed.";

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }) => resetDemoData(browser));

async function openAlexJob(crew: Page) {
  await crew.getByRole("navigation").getByRole("link", { name: "My Jobs" }).click();
  await crew.getByRole("link", { name: /Alex Rivera/ }).filter({ hasNotText: "Completed" }).click();
  await expect(crew.getByRole("heading", { level: 1, name: "Alex Rivera" })).toBeVisible();
}

/** Jordan proposes a new total (current + `extra`) with a preset reason; returns the proposed total. */
async function requestScopeChange(crew: Page, extra: number, reason: string): Promise<number> {
  await crew.getByRole("button", { name: /^Request scope/i }).click();
  const sheet = crew.getByRole("dialog", { name: "Request scope adjustment" });
  const price = sheet.getByRole("spinbutton", { name: /^New total price/ });
  const minutes = sheet.getByRole("spinbutton", { name: /^Revised time/ });
  await expect(sheet.getByRole("button", { name: "Send to customer" })).toBeDisabled();
  const proposed = Math.round(amount(await price.inputValue())) + extra;
  await price.fill(String(proposed));
  await minutes.fill(String(Number(await minutes.inputValue()) + 20));
  await sheet.getByRole("button", { name: reason }).click();
  await sheet.getByRole("button", { name: "Send to customer" }).click();
  await expect(crew.getByText("Waiting for customer to approve scope change")).toBeVisible();
  await expect(crew.getByText(new RegExp(`New total \\${usd(proposed)} · .+ — “${reason}”`))).toBeVisible();
  return proposed;
}

test.describe("Jordan, a cleaner", () => {
  let booking: Booking;

  test("sees open jobs with customer names and photos, but never the entry note", async ({ as }) => {
    const sam = await as("sam");
    booking = await bookBaseline(sam, { address: ADDRESS, entryNote: ENTRY_NOTE, daysAhead: 5 });

    const crew = await as("jordan");
    await expect(crew.getByRole("heading", { name: /^4 offers near you$/ })).toBeVisible();
    for (const name of ["Sam", "Dev", "Maria", "Priya"]) {
      const card = offerCard(crew, name);
      await expect(card, `${name}'s offer`).toHaveCount(1);
      await expect(card.getByText("Customer room photos")).toBeVisible();
      await expect(card.getByRole("img").first()).toBeVisible();
      await expect(card.getByRole("button", { name: /^Accept · \$/ })).toBeVisible();
    }
    const card = offerCard(crew, "Sam");
    await expect(card.getByRole("img", { name: "Kitchen" })).toBeVisible();
    await expect(card).toContainText("Sam · Ypsilanti");
    await expect(card).toContainText(booking.when);
    // Nothing on the radar gives away how to get in, or the street address.
    await expect(crew.getByText(ENTRY_NOTE)).toHaveCount(0);
    await expect(crew.getByText("Entry instructions")).toHaveCount(0);
    await expect(crew.getByText(ADDRESS)).toHaveCount(0);

    await card.getByRole("button", { name: "Details" }).click();
    const details = crew.getByRole("dialog", { name: "Sam's Deep Clean" });
    await expect(details.getByText("Ypsilanti · exact address after you accept")).toBeVisible();
    await expect(details.getByRole("img", { name: "Kitchen" })).toBeVisible();
    await expect(details.getByText(ENTRY_NOTE)).toHaveCount(0);
    await expect(details.getByText("Entry instructions")).toHaveCount(0);
    await expect(details.getByText(ADDRESS)).toHaveCount(0);
    await expectNoHorizontalOverflow(crew);
    await details.getByRole("button", { name: "Close" }).click();
  });

  test("claims a job and then sees the entry note and address", async ({ as }) => {
    const crew = await as("jordan");
    await offerCard(crew, "Sam").getByRole("button", { name: /^Accept/ }).click();

    await expect(crew).toHaveURL(new RegExp(`/crew/jobs/${booking.id}$`));
    await expect(crew.getByRole("heading", { level: 1, name: "Sam Brooks" })).toBeVisible();
    await expect(crew.getByText("Crew Assigned")).toBeVisible();
    await expect(crew.getByText("Entry instructions")).toBeVisible();
    await expect(crew.getByText(ENTRY_NOTE)).toBeVisible();
    await expect(crew.getByText("Private to this job. Don't share or save it elsewhere.")).toBeVisible();
    await expect(crew.getByRole("link", { name: new RegExp(`^${ADDRESS}`) })).toBeVisible();
    await expect(crew.getByRole("button", { name: "Start cleaning" })).toBeVisible();

    // The customer sees who is coming.
    const sam = await as("sam");
    await sam.goto(`/customer/jobs/${booking.id}`);
    await expect(sam.getByRole("heading", { level: 2, name: "Crew Assigned" })).toBeVisible();
    await expect(sam.getByText("Jordan Lee", { exact: true })).toBeVisible();
  });

  test("hands a job back before it starts", async ({ as }) => {
    const crew = await as("jordan");
    await crew.getByRole("navigation").getByRole("link", { name: "My Jobs" }).click();
    await crew.getByRole("link", { name: /Sam Brooks/ }).click();
    await crew.getByRole("button", { name: "Hand back this clean" }).click();

    const confirm = crew.getByRole("dialog", { name: "Hand back this clean?" });
    await expect(confirm.getByText(/You'll be taken off Sam Brooks's clean on/)).toBeVisible();
    await expect(confirm.getByText("It goes back to the open list for any cleaner to claim.")).toBeVisible();
    await confirm.getByRole("button", { name: "Yes, hand it back" }).click();

    // Back on the radar with the offer open again, and off Jordan's list.
    await expect(crew).toHaveURL(/\/crew$/);
    await expect(offerCard(crew, "Sam")).toHaveCount(1);
    await crew.getByRole("navigation").getByRole("link", { name: "My Jobs" }).click();
    await expect(crew.getByRole("heading", { level: 1, name: "My Jobs" })).toBeVisible();
    await expect(crew.getByRole("link", { name: /Alex Rivera/ }).first()).toBeVisible();
    await expect(crew.getByRole("link", { name: /Sam Brooks/ })).toHaveCount(0);

    // The note is out of reach again.
    await crew.goto(`/crew/jobs/${booking.id}`);
    await expect(crew.getByText("This job isn't yours yet")).toBeVisible();
    await expect(crew.getByText(ENTRY_NOTE)).toHaveCount(0);

    const sam = await as("sam");
    await sam.goto(`/customer/jobs/${booking.id}`);
    await expect(sam.getByRole("heading", { level: 2, name: "Looking for Crew" })).toBeVisible();
  });

  test("requests a scope change; the customer declines one and approves the next", async ({ as }) => {
    const crew = await as("jordan");
    const alex = await as("alex");
    await openAlexJob(crew);
    await alex.getByRole("link", { name: /Cleaning live/ }).click();
    const before = amount(await tile(alex, "Total").innerText());

    // Declined: nothing changes.
    const first = await requestScopeChange(crew, 30, "Clutter needs clearing before cleaning");
    await expect(alex.getByText("Crew requested a scope change")).toBeVisible();
    await expect(alex.getByText("“Clutter needs clearing before cleaning”")).toBeVisible();
    await expect(alex.getByText(`+${usd(first - before)}`)).toBeVisible();
    await expectNoHorizontalOverflow(alex);
    await alex.getByRole("button", { name: "Decline", exact: true }).click();
    await expect(alex.getByText(new RegExp(`Declined scope change to \\${usd(first)}`))).toBeVisible();
    await expect(tile(alex, "Total")).toHaveText(usd(before));
    await expect(crew.getByText(new RegExp(`Customer declined \\${usd(first)}`))).toBeVisible();
    await expect(crew.getByText("Waiting for customer to approve scope change")).toBeHidden();

    // Approved: the total moves, the deposit doesn't.
    const deposit = amount(await tile(alex, "Deposit").innerText());
    const second = await requestScopeChange(crew, 50, "Pet hair throughout");
    await expect(alex.getByText("“Pet hair throughout”")).toBeVisible();
    await alex.getByRole("button", { name: "Approve", exact: true }).click();
    await expect(alex.getByText(new RegExp(`Approved scope change to \\${usd(second)}`))).toBeVisible();
    await expect(tile(alex, "Total")).toHaveText(usd(second));
    await expect(tile(alex, "Deposit")).toHaveText(usd(deposit));
    await expect(tile(alex, "Balance")).toHaveText(usd(Math.round((second - deposit) * 100) / 100));
    await expect(crew.getByText(new RegExp(`Customer approved \\${usd(second)}`))).toBeVisible();
    await expect(crew.getByRole("heading", { level: 2, name: "Room checklist" })).toBeVisible();
  });

  test("runs a clean through to submission with Fast-Verify", async ({ as }) => {
    const crew = await as("jordan");
    await openAlexJob(crew);
    await expect(crew.getByRole("button", { name: /^Submit/ })).toBeDisabled();
    await expect(crew.getByText(/^After photo needed:/)).toBeVisible();

    await fastVerify(crew);
    for (const room of ["Kitchen", "Main Bath", "Living Room", "Bedroom"]) {
      await expect(crew.getByRole("button", { name: new RegExp(`^${room} Verified ✓ Before ✓ After`) })).toBeVisible();
    }
    await expect(crew.getByText("4/4 rooms", { exact: false })).toBeVisible();
    await crew.getByRole("button", { name: /^Submit/ }).click();

    const submitted = topSheet(crew);
    await expect(submitted).toHaveAccessibleName("Submitted for walk-through!");
    await expect(submitted.getByText(/Pending payout/)).toBeVisible();
    await expect(submitted.getByText(/Customer can now review/)).toBeVisible();
    await submitted.getByRole("button", { name: "Close" }).click();

    await expect(crew.getByText("Ready for Walk-through")).toBeVisible();
    await expect(crew.getByText("Customer is reviewing")).toBeVisible();
    await crew.getByRole("navigation").getByRole("link", { name: "My Jobs" }).click();
    await expect(crew.getByRole("heading", { name: "Awaiting customer review" })).toBeVisible();

    const alex = await as("alex");
    await expect(alex.getByText("Your walk-through is ready")).toBeVisible();
  });
});
