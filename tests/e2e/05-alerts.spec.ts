import { bookBaseline, DAY_CHIP, expect, expectAlert, fastVerify, openBell, openOwnerJob, resetDemoData, test, topSheet, walkThroughRoom, type Booking } from "./support/app";

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }) => resetDemoData(browser));

/**
 * One clean, followed from booking to cancellation. After each step the person who should hear
 * about it opens the bell, finds the unread item and taps it; it must open that clean.
 */
test.describe("Alerts reach the right person and open the job", () => {
  let booking: Booking;
  const customerJob = () => new RegExp(`/customer/jobs/${booking.id}$`);
  const crewJob = () => new RegExp(`/crew/jobs/${booking.id}$`);
  const ownerJob = () => new RegExp(`/owner/jobs\\?job=${booking.id}$`);

  test("booking: the owner is told, and the bell counts it live", async ({ as }) => {
    const owner = await as("owner");
    const bell = owner.getByRole("button", { name: /^Notifications/ });
    await expect(bell).toHaveAccessibleName("Notifications");

    const sam = await as("sam");
    booking = await bookBaseline(sam, { address: "410 E Cross St, Ypsilanti, MI", entryNote: "Key under the blue pot.", daysAhead: 5 });

    // No reload: the unread count arrives over the live connection.
    await expect(bell).toHaveAccessibleName("Notifications, 1 unread");
    await expectAlert(owner, /^New booking/, ownerJob(), /Sam Brooks/);
    await expect(owner.getByRole("region", { name: "Manage this clean" })).toBeVisible();
    await expect(owner.getByRole("dialog", { name: "Baseline Deep Clean" }).getByText(/Sam Brooks\s*· crew unassigned/)).toBeVisible();
    await expect(bell).toHaveAccessibleName("Notifications");
  });

  test("assign: the cleaner and the customer are told", async ({ as }) => {
    const owner = await as("owner");
    const manage = await openOwnerJob(owner, "Sam Brooks");
    await manage.getByRole("button", { name: /^Assign a cleaner/ }).click();
    const picker = owner.getByRole("dialog", { name: "Assign a cleaner" });
    await picker.getByRole("radio", { name: /Jordan Lee/ }).click();
    await picker.getByRole("button", { name: "Assign Jordan" }).click();
    await expect(manage.getByRole("status").filter({ hasText: "Jordan Lee is now assigned and has been told." })).toBeVisible();

    const crew = await as("jordan");
    await expectAlert(crew, /^You have a new clean/, crewJob(), /You were assigned a deep clean on/);
    await expect(crew.getByRole("heading", { level: 1, name: "Sam Brooks" })).toBeVisible();
    await expect(crew.getByText("Key under the blue pot.")).toBeVisible();

    const sam = await as("sam");
    await expectAlert(sam, /^Your cleaner is confirmed/, customerJob());
    await expect(sam.getByRole("heading", { level: 2, name: "Crew Assigned" })).toBeVisible();
  });

  test("message: the customer's message reaches the cleaner and the owner; BrightClean's reply reaches the customer", async ({ as }) => {
    const sam = await as("sam");
    await sam.goto(`/customer/jobs/${booking.id}`);
    await sam.getByRole("button", { name: /^Chat with Jordan Lee/ }).click();
    const chat = sam.getByRole("dialog");
    await chat.getByPlaceholder("Message Jordan…").fill("Please use the side door.");
    await chat.getByRole("button", { name: "Send" }).click();
    await expect(chat.getByText("Please use the side door.")).toBeVisible();
    await chat.getByRole("button", { name: "Close" }).click();

    const crew = await as("jordan");
    await expectAlert(crew, /^New message/, crewJob(), /Sam Brooks sent you a message about the clean on/);
    await expect(crew.getByRole("heading", { level: 1, name: "Sam Brooks" })).toBeVisible();

    const owner = await as("owner");
    await expectAlert(owner, /^New message/, ownerJob(), /Sam Brooks sent a message/);
    const manage = owner.getByRole("region", { name: "Manage this clean" });
    await manage.getByRole("button", { name: /^Messages/ }).click();
    const ownerChat = owner.getByRole("dialog", { name: /You write as BrightClean/ });
    await expect(ownerChat.getByText("Please use the side door.")).toBeVisible();
    await ownerChat.getByPlaceholder("Message as BrightClean…").fill("Noted, thank you Sam.");
    await ownerChat.getByRole("button", { name: "Send" }).click();
    await expect(ownerChat.getByText("Noted, thank you Sam.")).toBeVisible();

    await sam.getByRole("link", { name: "Home", exact: true }).click();
    await expectAlert(sam, /^New message/, customerJob(), /BrightClean sent you a message/);
    // The notification itself never carries the chat text.
    const bell = await openBell(sam);
    await expect(bell.getByRole("button", { name: /^New message/ })).toBeVisible();
    await expect(bell.getByText("Noted, thank you Sam.")).toHaveCount(0);
    await bell.getByRole("button", { name: "Close" }).click();
  });

  test("reschedule: the customer and the cleaner are told the new time", async ({ as }) => {
    const owner = await as("owner");
    const manage = await openOwnerJob(owner, "Sam Brooks");
    await manage.getByRole("button", { name: /^Reschedule/ }).click();
    const sheet = owner.getByRole("dialog", { name: "Reschedule this clean" });
    await sheet.getByRole("button", { name: DAY_CHIP }).nth(8).click();
    await sheet.getByRole("button", { name: /^Midday / }).click();
    await sheet.getByRole("button", { name: "Save new time" }).click();
    const done = owner.getByRole("dialog", { name: "Time changed" });
    const when = await done.getByText(/· 11:00 AM–2:00 PM ET$/).innerText();
    await done.getByRole("button", { name: "Done" }).click();

    const sam = await as("sam");
    await expectAlert(sam, /^Your clean was rescheduled/, customerJob(), /Your deep clean is now on .+ at 11:00 AM/);
    await expect(sam.getByRole("main").getByText(when).first()).toBeVisible();

    const crew = await as("jordan");
    await expectAlert(crew, /^A clean was rescheduled/, crewJob(), /The deep clean for Sam Brooks moved to/);
    await expect(crew.getByRole("heading", { level: 1, name: "Sam Brooks" })).toBeVisible();
  });

  test("submit for review: the customer is told the walk-through is ready", async ({ as }) => {
    const crew = await as("jordan");
    await crew.goto(`/crew/jobs/${booking.id}`);
    await crew.getByRole("button", { name: "Start cleaning" }).click();
    await expect(crew.getByRole("heading", { level: 2, name: "Room checklist" })).toBeVisible();
    await fastVerify(crew);
    await crew.getByRole("button", { name: /^Submit/ }).click();
    await expect(topSheet(crew)).toHaveAccessibleName("Submitted for walk-through!");

    const sam = await as("sam");
    await expectAlert(sam, /^Your clean is ready to review/, customerJob(), /It is approved automatically on/);
    await expect(sam.getByText("Walk through your home")).toBeVisible();
    // The start was announced too.
    const bell = await openBell(sam);
    await expect(bell.getByRole("button", { name: /^Your clean has started/ })).toBeVisible();
    await bell.getByRole("button", { name: "Close" }).click();
  });

  test("touch-up: the cleaner is told which clean needs another pass", async ({ as }) => {
    const sam = await as("sam");
    await sam.goto(`/customer/jobs/${booking.id}`);
    const kitchen = walkThroughRoom(sam, "Kitchen");
    await kitchen.getByRole("button", { name: "Needs touch-up" }).click();
    await kitchen.getByLabel("Touch-up note for Kitchen").fill("Crumbs behind the toaster");
    await sam.getByRole("button", { name: "Request touch-up (1 room)" }).click();
    await expect(sam.getByText("Touch-up in progress", { exact: true })).toBeVisible();

    const crew = await as("jordan");
    await expectAlert(crew, /^Touch-up requested/, crewJob(), /The customer flagged rooms on the deep clean/);
    await expect(crew.getByText("The customer flagged 1 room in the walk-through.", { exact: false })).toBeVisible();
    await expect(crew.getByText("“Crumbs behind the toaster”")).toBeVisible();
  });

  test("cancel: the customer and the cleaner are told the clean is off", async ({ as }) => {
    const owner = await as("owner");
    const manage = await openOwnerJob(owner, "Sam Brooks");
    await manage.getByRole("button", { name: /^Cancel this clean/ }).click();
    const sheet = owner.getByRole("dialog", { name: "Cancel this clean?" });
    await sheet.getByRole("radio", { name: /^Refund the deposit/ }).click();
    await sheet.getByLabel(/^Reason/).fill("Crew van broke down");
    await sheet.getByRole("button", { name: "Cancel & refund" }).click();
    await expect(owner.getByRole("dialog", { name: "Clean cancelled" })).toBeVisible();

    const sam = await as("sam");
    await expectAlert(sam, /^Your clean was cancelled/, customerJob(), /Your deep clean on .+ was cancelled\./);
    await expect(sam.getByText(/^Cancelled /)).toBeVisible();
    await expect(sam.getByText(/“Crew van broke down”/)).toBeVisible();

    const crew = await as("jordan");
    await expectAlert(crew, /^A clean was cancelled/, crewJob(), /The deep clean on .+ was cancelled\./);
    await expect(crew.getByText("This job was cancelled")).toBeVisible();
  });
});
