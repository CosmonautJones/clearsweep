import { amount, DAY_CHIP, expect, expectNoHorizontalOverflow, openOwnerJob, resetDemoData, test, topSheet, usd } from "./support/app";
import type { Locator, Page } from "@playwright/test";

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }) => resetDemoData(browser));

const jobSheet = (page: Page) => page.getByRole("dialog", { name: "Baseline Deep Clean" });

/** Owner picks Jordan (the demo's one cleaner) for the job whose sheet is open. */
async function assignJordan(page: Page, manage: Locator) {
  await manage.getByRole("button", { name: /^Assign a cleaner/ }).click();
  const sheet = page.getByRole("dialog", { name: "Assign a cleaner" });
  const assign = sheet.getByRole("button", { name: "Choose a cleaner" });
  await expect(assign).toBeDisabled();
  await sheet.getByRole("radio", { name: /Jordan Lee/ }).click();
  await sheet.getByRole("button", { name: "Assign Jordan" }).click();
  await expect(manage.getByRole("status").filter({ hasText: "Jordan Lee is now assigned and has been told." })).toBeVisible();
}

/** The job's deposit, read from the "Cancel this clean" row ("Refund or keep the $x deposit"). */
async function depositOf(manage: Locator): Promise<number> {
  const row = manage.getByRole("button", { name: /^Cancel this clean/ });
  return amount(/the (\$[\d,.]+) deposit/.exec((await row.innerText()).replace(/\s+/g, " "))![1]);
}

async function openPricing(page: Page) {
  await page.getByRole("link", { name: "Pricing", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "Pricing & policies" })).toBeVisible();
  await expect(page.getByRole("spinbutton", { name: /^Per extra bedroom/ })).toBeVisible();
}

async function saveRate(page: Page, field: Locator, value: string) {
  await field.fill(value);
  await expect(page.getByText(/^1 unsaved change$/)).toBeVisible();
  await page.getByRole("button", { name: "Save rates" }).click();
  await expect(page.getByText("Saved — new bookings use these rates")).toBeVisible();
}

test.describe("BrightClean, the owner", () => {
  test("assigns, reassigns and unassigns a cleaner", async ({ as }) => {
    const page = await as("owner");
    const manage = await openOwnerJob(page, "Dev Patel");
    await expect(jobSheet(page).getByText(/Dev Patel\s*· crew unassigned/)).toBeVisible();
    await expectNoHorizontalOverflow(page);

    await assignJordan(page, manage);
    await expect(jobSheet(page).getByText(/Dev Patel\s*· crew Jordan Lee · Sparkle Squad/)).toBeVisible();
    await expect(jobSheet(page).getByText("Crew Assigned")).toBeVisible();

    // Reassign: the picker lists every active cleaner and marks who has the job. The demo has a
    // single cleaner, so there is nobody else to hand it to; the current one can't be picked again.
    await manage.getByRole("button", { name: /^Reassign or unassign/ }).click();
    const picker = page.getByRole("dialog", { name: "Reassign this clean" });
    const jordan = picker.getByRole("radio", { name: /Jordan Lee/ });
    await expect(jordan).toContainText("Assigned now");
    await expect(jordan).toBeDisabled();
    await expect(picker.getByRole("radio")).toHaveCount(1);
    await expect(picker.getByRole("button", { name: "Choose a cleaner" })).toBeDisabled();

    // Unassign from the same sheet.
    await picker.getByRole("button", { name: "Unassign — send back to open" }).click();
    const confirm = page.getByRole("dialog", { name: "Unassign Jordan?" });
    await expect(confirm.getByText(/This clean goes back to open/)).toBeVisible();
    await confirm.getByRole("button", { name: "Unassign", exact: true }).click();
    await expect(jobSheet(page).getByText(/Dev Patel\s*· crew unassigned/)).toBeVisible();
    await expect(jobSheet(page).getByText("Looking for Crew")).toBeVisible();
    await expect(manage.getByRole("button", { name: /^Assign a cleaner/ })).toBeVisible();
  });

  test("reschedule: nothing is preselected when the booked time isn't on the picker", async ({ as }) => {
    const page = await as("owner");
    // Maria's seeded window (10 AM–3 PM) is not one of the four arrival windows.
    const manage = await openOwnerJob(page, "Maria Chen");
    await manage.getByRole("button", { name: /^Reschedule/ }).click();
    const sheet = page.getByRole("dialog", { name: "Reschedule this clean" });
    await expect(sheet.getByRole("button", { name: "Pick a day and time" })).toBeDisabled();
    await expect(sheet.getByText(/^New time:/)).toHaveCount(0);
    // Picking a day alone still saves nothing.
    await sheet.getByRole("button", { name: DAY_CHIP }).nth(8).click();
    await expect(sheet.getByRole("button", { name: "Pick a day and time" })).toBeDisabled();
    await sheet.getByRole("button", { name: /^Midday / }).click();
    await expect(sheet.getByRole("button", { name: "Save new time" })).toBeEnabled();
  });

  test("reschedules a clean", async ({ as }) => {
    const page = await as("owner");
    const manage = await openOwnerJob(page, "Dev Patel");
    const row = manage.getByRole("button", { name: /^Reschedule/ });
    const before = await row.innerText();
    await row.click();

    const sheet = page.getByRole("dialog", { name: "Reschedule this clean" });
    await expect(sheet.getByText("Booked for")).toBeVisible();
    await sheet.getByRole("button", { name: DAY_CHIP }).nth(8).click();
    await sheet.getByRole("button", { name: /^Midday / }).click();
    await sheet.getByRole("button", { name: "Save new time" }).click();

    const done = page.getByRole("dialog", { name: "Time changed" });
    const when = await done.getByText(/· 11:00 AM–2:00 PM ET$/).innerText();
    await expect(done.getByText("The price is unchanged. The customer and the assigned cleaner are told about the new time.")).toBeVisible();
    await done.getByRole("button", { name: "Done" }).click();

    await expect(row).toContainText(when);
    expect(before).not.toContain(when);
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await expect(page.getByRole("button", { name: /^Dev Patel / })).toContainText(when.split(" · ")[0]);
  });

  test("keeps a private note on a job", async ({ as }) => {
    const page = await as("owner");
    let manage = await openOwnerJob(page, "Dev Patel");
    const note = "Gate code changed to 7788. Prefers texts.";
    await manage.getByRole("textbox", { name: /^Private note/ }).fill(note);
    await manage.getByRole("button", { name: "Save note" }).click();
    await expect(manage.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();

    await page.reload();
    manage = await openOwnerJob(page, "Dev Patel");
    await expect(manage.getByRole("textbox", { name: /^Private note/ })).toHaveValue(note);
    await expect(manage.getByText("Private note — only the owner sees this")).toBeVisible();
  });

  test("chats with the customer as BrightClean", async ({ as }) => {
    const page = await as("owner");
    const manage = await openOwnerJob(page, "Alex Rivera", /Cleaning in Progress/);
    await manage.getByRole("button", { name: /^Messages/ }).click();
    const chat = page.getByRole("dialog", { name: /You write as BrightClean/ });
    await expect(chat).toContainText("Alex Rivera & Jordan Lee");
    const text = `Running ten minutes late today, sorry! (${Date.now()})`;
    await chat.getByPlaceholder("Message as BrightClean…").fill(text);
    await chat.getByRole("button", { name: "Send" }).click();
    await expect(chat.getByText(text)).toBeVisible();
    await expectNoHorizontalOverflow(page);

    // Alex reads it, signed "BrightClean" rather than the owner's own name.
    const alex = await as("alex");
    await alex.getByRole("link", { name: /Cleaning live/ }).click();
    await alex.getByRole("button", { name: /^Chat with Jordan Lee/ }).click();
    const thread = alex.getByRole("dialog");
    await expect(thread.getByText(text)).toBeVisible();
    await expect(thread.getByText("BrightClean", { exact: true })).toBeVisible();
  });

  test("pauses and reactivates Jordan", async ({ as }) => {
    const page = await as("owner");
    const crew = await as("jordan");
    await page.getByRole("link", { name: "Crew", exact: true }).click();
    const jordan = page.getByRole("listitem").filter({ hasText: "Jordan Lee" });
    await expect(jordan).toBeVisible();
    try {
      await jordan.getByRole("button", { name: "Deactivate" }).click();
      const confirm = page.getByRole("dialog", { name: /^Deactivate Jordan Lee/ });
      await expect(confirm.getByText("They go offline and can't see or claim open jobs.")).toBeVisible();
      await confirm.getByRole("button", { name: "Deactivate" }).click();
      await expect(jordan.getByText("Deactivated")).toBeVisible();
      await expect(jordan.getByRole("button", { name: "Reactivate" })).toBeVisible();

      // Jordan is told, loses the open-job feed, and can't be given new work.
      await expect(crew.getByText("Your crew access is paused — contact BrightClean")).toBeVisible();
      await expect(crew.getByRole("button", { name: /^Accept/ })).toHaveCount(0);
      await expectNoHorizontalOverflow(crew);
      const manage = await openOwnerJob(page, "Dev Patel");
      await manage.getByRole("button", { name: /^Assign a cleaner/ }).click();
      await expect(topSheet(page).getByText("No active cleaners yet")).toBeVisible();
      await topSheet(page).getByRole("button", { name: "Close" }).click();
    } finally {
      await page.goto("/owner/crew");
      await expect(jordan).toBeVisible();
      const reactivate = jordan.getByRole("button", { name: "Reactivate" });
      if (await reactivate.isVisible()) await reactivate.click();
    }
    await expect(jordan.getByRole("button", { name: "Deactivate" })).toBeVisible();
    await expect(jordan.getByText("Deactivated")).toHaveCount(0);

    // Back in: the notice is gone and Jordan can go online again.
    await expect(crew.getByText("Your crew access is paused — contact BrightClean")).toHaveCount(0);
    await crew.goto("/crew");
    await crew.getByRole("button", { name: "Go online now" }).click();
    await expect(crew.getByRole("status").filter({ hasText: "You're online — offers are live." })).toBeVisible();
    await expect(crew.getByRole("button", { name: /^Online · / })).toBeVisible();
  });

  test("handles a cleaner no-show, then a customer no-show", async ({ as }) => {
    const page = await as("owner");
    const manage = await openOwnerJob(page, "Maria Chen");
    const sheet = jobSheet(page);
    const deposit = await depositOf(manage);

    // Cleaner no-show: back to open, recorded in the private note, booking untouched.
    await assignJordan(page, manage);
    await manage.getByRole("button", { name: /^Cleaner didn't show/ }).click();
    const crewConfirm = page.getByRole("dialog", { name: "Cleaner didn't show?" });
    await expect(crewConfirm.getByText("Leave the customer's booking, time and deposit as they are.")).toBeVisible();
    await crewConfirm.getByRole("button", { name: "Yes, send back to open" }).click();
    await expect(manage.getByRole("status").filter({ hasText: "Marked as a no-show. Jordan Lee is off this clean and it's open again." })).toBeVisible();
    await expect(sheet.getByText(/Maria Chen\s*· crew unassigned/)).toBeVisible();
    await expect(sheet.getByText("Looking for Crew")).toBeVisible();
    await expect(manage.getByRole("textbox", { name: /^Private note/ })).toHaveValue(/Crew no-show: Jordan Lee/);

    // Customer no-show: cancelled, deposit kept.
    await assignJordan(page, manage);
    await manage.getByRole("button", { name: /^Customer wasn't there/ }).click();
    const customerConfirm = page.getByRole("dialog", { name: "Customer wasn't there?" });
    await expect(customerConfirm.getByText(`Keep the ${usd(deposit)} deposit`)).toBeVisible();
    await customerConfirm.getByRole("button", { name: "Yes, cancel & keep deposit" }).click();
    await expect(sheet.getByText("Cancelled", { exact: true })).toBeVisible();
    await expect(sheet.getByText("Cancelled: “Customer no-show”")).toBeVisible();
    await expect(sheet.getByRole("listitem").filter({ hasText: "Deposit kept (late cancellation)" })).toBeVisible();
    await expect(sheet.getByText(new RegExp(`Total paid \\(deposit kept\\)\\s*\\${usd(deposit)}`))).toBeVisible();
    await expect(manage.getByRole("button", { name: /^Cancel this clean/ })).toBeHidden();
  });

  test("cancels a clean with a refund, and another keeping the deposit", async ({ as }) => {
    const page = await as("owner");

    // Refund.
    let manage = await openOwnerJob(page, "Priya Shah");
    let deposit = await depositOf(manage);
    await manage.getByRole("button", { name: /^Cancel this clean/ }).click();
    let sheet = page.getByRole("dialog", { name: "Cancel this clean?" });
    await expect(sheet.getByRole("button", { name: "Cancel clean" })).toBeDisabled();
    await sheet.getByRole("radio", { name: /^Refund the deposit/ }).click();
    await sheet.getByLabel(/^Reason/).fill("Storm warning");
    await sheet.getByRole("button", { name: "Cancel & refund" }).click();
    let result = page.getByRole("dialog", { name: "Clean cancelled" });
    await expect(result.getByText(`${usd(deposit)} deposit refunded`)).toBeVisible();
    await result.getByRole("button", { name: "Done" }).click();
    await expect(jobSheet(page).getByText("Cancelled: “Storm warning”")).toBeVisible();
    await expect(jobSheet(page).getByRole("listitem").filter({ hasText: "Deposit refunded" })).toContainText(`−${usd(deposit)}`);
    await jobSheet(page).getByRole("button", { name: "Close" }).click();

    // Keep the deposit.
    manage = await openOwnerJob(page, "Dev Patel");
    deposit = await depositOf(manage);
    await manage.getByRole("button", { name: /^Cancel this clean/ }).click();
    sheet = page.getByRole("dialog", { name: "Cancel this clean?" });
    await sheet.getByRole("radio", { name: /^Keep the deposit/ }).click();
    await sheet.getByRole("button", { name: "Cancel & keep deposit" }).click();
    result = page.getByRole("dialog", { name: "Clean cancelled" });
    await expect(result.getByText(`${usd(deposit)} deposit kept`)).toBeVisible();
    await result.getByRole("button", { name: "Done" }).click();
    await expect(jobSheet(page).getByRole("listitem").filter({ hasText: "Deposit kept (late cancellation)" })).toBeVisible();
    await jobSheet(page).getByRole("button", { name: "Close" }).click();

    // Both show as cancelled in the list.
    await expect(page.getByRole("button", { name: /^Priya Shah / })).toContainText("Cancelled");
    await expect(page.getByRole("button", { name: /^Dev Patel / })).toContainText("Cancelled");
  });

  test("edits a rate and restores it", async ({ as }) => {
    const page = await as("owner");
    await openPricing(page);
    const field = page.getByRole("spinbutton", { name: /^Per extra bedroom/ });
    const original = await field.inputValue();
    const changed = String(Number(original) + 1);
    try {
      await saveRate(page, field, changed);
      await page.reload();
      await expect(page.getByRole("spinbutton", { name: /^Per extra bedroom/ })).toHaveValue(changed);
    } finally {
      // Rate edits survive "Reset demo data", so always put the shared rate card back.
      await page.goto("/owner/pricing");
      const again = page.getByRole("spinbutton", { name: /^Per extra bedroom/ });
      await expect(again).toHaveValue(/\d/);
      if ((await again.inputValue()) !== original) await saveRate(page, again, original);
    }
    await page.reload();
    await expect(page.getByRole("spinbutton", { name: /^Per extra bedroom/ })).toHaveValue(original);
  });

  test("refuses a rate that is out of range", async ({ as }) => {
    const page = await as("owner");
    await openPricing(page);
    const save = page.getByRole("button", { name: "Save rates" });

    // The form itself blocks an impossible deposit.
    const deposit = page.getByRole("spinbutton", { name: /^Deposit at booking/ });
    const depositBefore = await deposit.inputValue();
    await deposit.fill("150");
    await expect(deposit).toHaveAttribute("aria-invalid", "true");
    await save.click();
    await expect(page.getByRole("alert").filter({ hasText: "Fix the highlighted field first: Deposit at booking" })).toBeVisible();
    await page.getByRole("button", { name: "Undo changes" }).click();
    await expect(deposit).toHaveValue(depositBefore);

    // The server refuses a multiplier the form lets through, and says why.
    const heavy = page.getByRole("spinbutton", { name: /^Heavy/ });
    const heavyBefore = await heavy.inputValue();
    await heavy.fill("9");
    await save.click();
    await expect(page.getByRole("alert").filter({ hasText: "Rate card: condition multiplier for heavy must be between 0.5 and 5" })).toBeVisible();
    await expectNoHorizontalOverflow(page);
    await page.getByRole("button", { name: "Undo changes" }).click();
    await expect(heavy).toHaveValue(heavyBefore);

    // Nothing was saved.
    await page.reload();
    await expect(page.getByRole("spinbutton", { name: /^Heavy/ })).toHaveValue(heavyBefore);
    await expect(page.getByRole("spinbutton", { name: /^Deposit at booking/ })).toHaveValue(depositBefore);
  });

  test("invites a cleaner (link shown once) and revokes the invite", async ({ as }) => {
    const page = await as("owner");
    await page.getByRole("link", { name: "Crew", exact: true }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Crew" })).toBeVisible();
    const email = `e2e-cleaner-${Date.now()}@example.com`;
    const pending = page.getByRole("listitem").filter({ hasText: email });
    try {
      await page.getByLabel("Email").fill(email);
      await page.getByLabel("Name").fill("Casey Tester");
      await page.getByRole("button", { name: "Create invite link" }).click();

      await expect(page.getByText("Invite ready")).toBeVisible();
      const link = page.getByText(/\/invite\/[0-9a-f-]{36}$/);
      await expect(link).toBeVisible();
      await expect(page.getByText(/This link is shown only once\./)).toBeVisible();
      await expect(pending).toContainText("Casey Tester");
      await expectNoHorizontalOverflow(page);

      // Shown once: gone after dismissing, and not recoverable from the pending list or a reload.
      await page.getByRole("button", { name: "Done — I've sent it" }).click();
      await expect(link).toHaveCount(0);
      await expect(pending).not.toContainText("/invite/");
      await page.reload();
      await expect(pending).toBeVisible();
      await expect(page.getByText(/\/invite\//)).toHaveCount(0);
    } finally {
      if (await pending.count()) await pending.getByRole("button", { name: "Revoke" }).click();
    }
    await expect(pending).toHaveCount(0);
    await expect(page.getByText("No invites waiting.")).toBeVisible();
  });

  test("schedules recurring visits on demand", async ({ as }) => {
    const page = await as("owner");
    const run = page.getByRole("button", { name: "Schedule recurring visits now" });
    const result = page.getByRole("status").filter({ hasText: /scheduled|No visits are due/ });

    // Whether a visit is due depends on today's date; either way the owner gets a count.
    await run.click();
    await expect(result).toHaveText(/^\s*(\d+ visits? scheduled|No visits are due in the next 14 days\.)$/);
    // Running it again books nothing twice.
    await run.click();
    await expect(result).toHaveText("No visits are due in the next 14 days.");
  });
});
