import { amount, bookBaseline, DAY_CHIP, expect, expectNoHorizontalOverflow, resetDemoData, test, tile, topSheet, usd, type Booking } from "./support/app";

const ADDRESS = "410 E Cross St, Ypsilanti, MI";
const ENTRY_NOTE = "Side door code 4821. Lockbox on the railing. Friendly dog.";

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }) => resetDemoData(browser));

test.describe("Sam, a first-time customer", () => {
  let booking: Booking;

  test("books a baseline deep clean with an entry note and sample photos", async ({ as }) => {
    const page = await as("sam");
    await expect(page.getByRole("heading", { name: "Start with your Baseline Deep Clean" })).toBeVisible();
    await expectNoHorizontalOverflow(page);

    booking = await bookBaseline(page, { address: ADDRESS, entryNote: ENTRY_NOTE, daysAhead: 5, window: "Morning" });

    // Tracker: total, deposit and balance add up and match what checkout charged.
    await expect(tile(page, "Total")).toHaveText(usd(booking.total));
    await expect(tile(page, "Deposit")).toHaveText(usd(booking.deposit));
    const balance = amount(await tile(page, "Balance").innerText());
    expect(balance).toBeCloseTo(booking.total - booking.deposit, 2);
    await expect(page.getByText(ADDRESS)).toBeVisible();
    await expect(page.getByText(/8:00 AM–11:00 AM ET/).first()).toBeVisible();

    // The entry note is on the tracker, marked private.
    await expect(page.getByRole("heading", { name: "Entry instructions" })).toBeVisible();
    await expect(page.getByText(ENTRY_NOTE)).toBeVisible();
    await expect(page.getByText("Only you and your assigned cleaner can see this")).toBeVisible();

    // The sample photo and the deposit receipt are there too.
    await expect(page.getByRole("img", { name: "Kitchen, your photo" })).toBeVisible();
    const payments = page.getByRole("listitem").filter({ hasText: "Booking deposit" });
    await expect(payments).toHaveCount(1);
    await expect(payments).toContainText(usd(booking.deposit));
    await expect(page.getByText(/^Free cancellation until \d+ h before your clean\.$/)).toBeVisible();
  });

  test("changes the time while the clean is far enough away", async ({ as }) => {
    const page = await as("sam");
    await page.getByRole("navigation").getByRole("link", { name: "My Cleans" }).click();
    await page.getByRole("link", { name: /Looking for Crew/ }).click();
    await expect(page).toHaveURL(new RegExp(`${booking.id}$`));

    await page.getByRole("button", { name: "Change time" }).click();
    const sheet = page.getByRole("dialog", { name: "Change time" });
    await expect(sheet.getByText("Booked for")).toBeVisible();
    await expect(sheet.getByText(booking.when, { exact: true })).toBeVisible();
    await expect(sheet.getByRole("button", { name: "Pick a different time" })).toBeDisabled();
    await sheet.getByRole("button", { name: DAY_CHIP }).nth(7).click();
    await sheet.getByRole("button", { name: /^Afternoon / }).click();
    await expect(sheet.getByText(/New time: .+ · 2:00 PM–5:00 PM ET\. The price stays the same\./)).toBeVisible();
    await sheet.getByRole("button", { name: "Save new time" }).click();

    const done = page.getByRole("dialog", { name: "Time changed" });
    await expect(done.getByText(/· 2:00 PM–5:00 PM ET$/)).toBeVisible();
    await expect(done.getByText("The price is unchanged and your cleaner stays the same. We've let them know.")).toBeVisible();
    const newWhen = await done.getByText(/· 2:00 PM–5:00 PM ET$/).innerText();
    expect(newWhen).not.toBe(booking.when);
    await done.getByRole("button", { name: "Done" }).click();

    await expect(page.getByRole("main").getByText(newWhen).first()).toBeVisible();
    await expect(tile(page, "Total")).toHaveText(usd(booking.total));
  });

  test("cancels more than 48 h ahead and gets the deposit back", async ({ as }) => {
    const page = await as("sam");
    await page.goto(`/customer/jobs/${booking.id}`);
    await page.getByRole("button", { name: "Cancel clean" }).click();

    const sheet = page.getByRole("dialog", { name: "Cancel this clean?" });
    await expect(sheet.getByText(`Your ${usd(booking.deposit)} deposit is refunded`)).toBeVisible();
    await expect(sheet.getByText(/outside the 48 h window, so you get the full deposit back/)).toBeVisible();
    await sheet.getByLabel(/^Reason/).fill("Plans changed");
    await sheet.getByRole("button", { name: "Cancel clean" }).click();

    const result = page.getByRole("dialog", { name: "Clean cancelled" });
    await expect(result.getByText(`${usd(booking.deposit)} deposit refunded`)).toBeVisible();
    await expect(result.getByText(/\(48 h free-cancellation window\)/)).toBeVisible();
    await result.getByRole("button", { name: "Done" }).click();

    await expect(page.getByText(/^Cancelled /)).toBeVisible();
    await expect(page.getByText(/“Plans changed”/)).toBeVisible();
    await expect(page.getByRole("listitem").filter({ hasText: "Deposit refunded" })).toContainText(`−${usd(booking.deposit)}`);
    await expect(page.getByText(/Total paid \(after refund\)\s*\$0/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Cancel clean" })).toBeHidden();
    await expect(page.getByRole("button", { name: "Change time" })).toBeHidden();
  });

  test("inside the 48 h window: change is refused with the “too close” message, cancelling keeps the deposit", async ({ as }) => {
    const page = await as("sam");
    // Tomorrow evening is always between 17 and 41 hours away.
    const soon = await bookBaseline(page, { address: ADDRESS, daysAhead: 1, window: "Evening" });
    await expect(page.getByText(`Within 48 h of the start: cancelling keeps the ${usd(soon.deposit)} deposit.`)).toBeVisible();

    await page.getByRole("button", { name: "Change time" }).click();
    const sheet = topSheet(page);
    await sheet.getByRole("button", { name: DAY_CHIP }).nth(6).click();
    await sheet.getByRole("button", { name: /^Morning / }).click();
    await sheet.getByRole("button", { name: "Save new time" }).click();
    const alert = sheet.getByRole("alert");
    await expect(alert).toContainText("Too close to the start to change online — message us instead");
    await expect(alert.getByRole("button", { name: "Message us" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await sheet.getByRole("button", { name: "Close" }).click();
    // Still booked for the original time.
    await expect(page.getByRole("main").getByText(soon.when).first()).toBeVisible();

    await page.getByRole("button", { name: "Cancel clean" }).click();
    const cancel = page.getByRole("dialog", { name: "Cancel this clean?" });
    await expect(cancel.getByText(`Your ${usd(soon.deposit)} deposit is kept`)).toBeVisible();
    await expect(cancel.getByText(/Cancellations within 48 h of the\s+start keep the deposit/)).toBeVisible();
    await cancel.getByRole("button", { name: `Cancel & forfeit ${usd(soon.deposit)}` }).click();

    const result = page.getByRole("dialog", { name: "Clean cancelled" });
    await expect(result.getByText(`${usd(soon.deposit)} deposit kept`)).toBeVisible();
    await result.getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("listitem").filter({ hasText: "Deposit kept (late cancellation)" })).toBeVisible();
    await expect(page.getByText(new RegExp(`Total paid \\(deposit kept\\)\\s*\\${usd(soon.deposit)}`))).toBeVisible();
  });
});
