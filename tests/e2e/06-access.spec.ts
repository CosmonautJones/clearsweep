import { bookBaseline, expect, expectNoHorizontalOverflow, resetDemoData, signInAs, test, UUID, type Booking } from "./support/app";

const ADDRESS = "410 E Cross St, Ypsilanti, MI";
const ENTRY_NOTE = "Garage keypad 2468.";

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({ browser }) => resetDemoData(browser));

test.describe("Access rules", () => {
  let booking: Booking;

  test("the header role switcher moves between the four demo seats", async ({ as }) => {
    // Lands as Sam from the landing page buttons, then switches in the header like a demo visitor.
    const page = await as("sam");
    const switcher = page.getByRole("button", { name: /^Switch demo role/ });
    await expect(switcher).toHaveAccessibleName("Switch demo role (now Customer)");

    await switcher.click();
    const menu = page.getByRole("menu");
    await expect(menu.getByRole("menuitemradio")).toHaveCount(4);
    await expect(menu.getByRole("menuitemradio", { name: /^First-time customer/ })).toHaveAttribute("aria-checked", "true");
    await expectNoHorizontalOverflow(page);
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();

    await signInAs(page, "jordan");
    await expect(switcher).toHaveAccessibleName("Switch demo role (now Crew)");
    await signInAs(page, "owner");
    await expect(switcher).toHaveAccessibleName("Switch demo role (now Owner)");
    await signInAs(page, "alex");
    await expect(page.getByText("Your plan")).toBeVisible();
    await signInAs(page, "sam");
    await expect(page.getByRole("heading", { name: "Start with your Baseline Deep Clean" })).toBeVisible();
  });

  test("a customer who opens /owner or /crew is sent to their own home", async ({ as }) => {
    const sam = await as("sam");
    for (const path of ["/owner", "/owner/jobs", "/owner/pricing", "/owner/crew", "/crew", "/crew/jobs", "/crew/earnings"]) {
      await sam.goto(path);
      await expect(sam, `${path} as a customer`).toHaveURL(/\/customer$/);
      await expect(sam.getByRole("heading", { level: 1, name: "Sam", exact: true })).toBeVisible();
      // Nothing from the other role's area was shown on the way.
      await expect(sam.getByRole("heading", { name: /Business overview|All jobs|Pricing & policies|My Jobs/ })).toHaveCount(0);
    }
    await expectNoHorizontalOverflow(sam);
  });

  test("a customer cannot open another customer's clean", async ({ as }) => {
    const alex = await as("alex");
    await alex.getByRole("link", { name: /Cleaning live/ }).click();
    await expect(alex).toHaveURL(new RegExp(`/customer/jobs/${UUID.source}$`));
    const alexJob = new URL(alex.url()).pathname;

    const sam = await as("sam");
    await sam.goto(alexJob);
    await expect(sam.getByText("Clean not found")).toBeVisible();
    await expect(sam.getByText("215 N Huron St")).toHaveCount(0);
    await expect(sam.getByText(/lockbox, code/)).toHaveCount(0);
  });

  test("a cleaner cannot open another customer's job URL", async ({ as }) => {
    const sam = await as("sam");
    booking = await bookBaseline(sam, { address: ADDRESS, entryNote: ENTRY_NOTE, daysAhead: 5 });

    const crew = await as("jordan");
    // The customer's own view of the clean.
    await crew.goto(`/customer/jobs/${booking.id}`);
    await expect(crew).toHaveURL(/\/crew$/);
    await expect(crew.getByText(ENTRY_NOTE)).toHaveCount(0);

    // The crew view of a clean Jordan hasn't claimed: no address, no way in.
    await crew.goto(`/crew/jobs/${booking.id}`);
    await expect(crew.getByText("This job isn't yours yet")).toBeVisible();
    await expect(crew.getByText("Accept it from the radar to start working it.")).toBeVisible();
    await expect(crew.getByText(ENTRY_NOTE)).toHaveCount(0);
    await expect(crew.getByText("Entry instructions")).toHaveCount(0);
    await expect(crew.getByText(ADDRESS)).toHaveCount(0);
    await expect(crew.getByRole("button", { name: "Start cleaning" })).toHaveCount(0);

    // And the owner's area is closed to the crew.
    await crew.goto(`/owner/jobs?job=${booking.id}`);
    await expect(crew).toHaveURL(/\/crew$/);
    await expect(crew.getByRole("region", { name: "Manage this clean" })).toHaveCount(0);
  });

  test("/login and /signup go to the landing page in demo mode", async ({ page }) => {
    for (const path of ["/login", "/signup"]) {
      await page.goto(path);
      await expect(page, `${path} signed out`).toHaveURL(/\/$/);
      await expect(page.getByText("Try the demo — pick a seat")).toBeVisible();
      await expect(page.getByLabel(/password/i)).toHaveCount(0);
    }
    // Role areas need a seat too.
    for (const path of ["/customer", "/crew", "/owner"]) {
      await page.goto(path);
      await expect(page, `${path} signed out`).toHaveURL(/\/$/);
      await expect(page.getByRole("button", { name: /Try a first clean/ })).toBeVisible();
    }
    await expectNoHorizontalOverflow(page);
  });

  test("/login and /signup send a signed-in visitor to their home", async ({ as }) => {
    const crew = await as("jordan");
    for (const path of ["/login", "/signup"]) {
      await crew.goto(path);
      await expect(crew, `${path} as crew`).toHaveURL(/\/crew$/);
      await expect(crew.getByLabel(/password/i)).toHaveCount(0);
    }
  });
});
