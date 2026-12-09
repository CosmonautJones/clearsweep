import { expect, test } from "@playwright/test";
import {
  DAY_CHIP,
  offerCard,
  resetDemoData,
  signInAs,
  topSheet,
} from "../e2e/support/app";
import { soft, startSegment } from "./director";

/**
 * The recorded ScrubSite walkthrough for the Ann Arbor SPARK pitch (npm run demo:record).
 *
 * Four phones, one story: a new customer books, a cleaner takes the job and documents every room,
 * a member approves a finished clean, and the cleaning company runs its hub. It drives the shared
 * public demo (never the live site), resets the demo data before and after, and writes one video
 * and one caption file per phone to demo-output/. scripts/demo/compose_walkthrough.py turns those
 * into the finished 1080p video.
 */

const ADDRESS = "410 E Cross St, Ypsilanti, MI";
const ENTRY_NOTE = "Side door code 4821. Friendly dog named Biscuit.";

test("ScrubSite demo walkthrough", async ({ browser, baseURL }) => {
  test.setTimeout(20 * 60_000);
  const base = baseURL ?? "https://clearsweep.vercel.app";
  let bookedJobId = "";
  await resetDemoData(browser);

  // ── 1. A new customer books ───────────────────────────────────────────────
  {
    const s = await startSegment(browser, {
      name: "01-customer-books",
      kicker: "Customer · ScrubSite app",
      baseURL: base,
    });
    const p = s.page;
    await p.goto("/?appearance=light");
    await expect(
      p.getByRole("button", { name: /Try a first clean/ }),
    ).toBeVisible();
    await s.beat(600);
    s.markStart();
    await s.say(
      "Customers book a vetted local cleaning company in a few taps, and see every room get cleaned.",
      3800,
    );
    await s.glide(560, 1600);
    await s.beat(800);
    await p.getByRole("button", { name: /Try a first clean/ }).click();
    await expect(
      p.getByRole("heading", { name: "Start with your Baseline Deep Clean" }),
    ).toBeVisible();
    await s.say(
      "New customers start with a Baseline Deep Clean, so the first visit sets the standard for every visit after.",
      3600,
    );

    await p.getByRole("link", { name: /Book my Baseline Deep Clean/ }).click();
    await expect(p.getByText("Step 1 of 4")).toBeVisible();
    await p
      .getByLabel("Service address")
      .pressSequentially(ADDRESS, { delay: 35 });
    await soft("entry note", async () => {
      // From 1.x the note sits behind an "Add entry instructions" button.
      const open = p.getByRole("button", { name: /Add entry instructions/ });
      if (await open.isVisible()) await open.click();
      await p
        .getByLabel(/^Entry instructions/)
        .pressSequentially(ENTRY_NOTE, { delay: 25 });
    });
    await s.say(
      "Address and entry notes. Only the cleaner who takes the job will ever see the entry note.",
      3000,
    );
    const next = p.getByRole("button", { name: "Continue", exact: true });
    await next.click();
    await expect(p.getByText("Step 2 of 4")).toBeVisible();
    await s.say(
      "Home size and plan shape the quote. Members get regular visits and deep-clean credits.",
      3200,
    );
    await soft("show plan step", () => s.glide(420, 1400));
    await next.click();
    await expect(p.getByText("Step 3 of 4")).toBeVisible();
    // From 1.x the room list starts from the home's size; add a kitchen only if it isn't there.
    if (
      !(await p.getByRole("textbox", { name: "Room name" }).first().isVisible())
    )
      await p.getByRole("button", { name: "Kitchen", exact: true }).click();
    await p.getByRole("button", { name: /Use sample photos/ }).click();
    await expect(
      p.getByRole("img", { name: /^Overview of / }).first(),
    ).toBeVisible();
    await s.say(
      "Customers add a photo of each room. Photos feed pricing, timing and which cleaner fits the job.",
      3400,
    );
    await next.click();
    await expect(p.getByText("Step 4 of 4")).toBeVisible();
    await p.getByRole("button", { name: DAY_CHIP }).nth(5).click();
    await s.beat(500);
    await p.getByRole("button", { name: /^Morning / }).click();
    await s.say("Pick a day and a three-hour arrival window.", 2400);
    await p.getByRole("button", { name: /^Continue ·/ }).click();
    const checkout = p.getByRole("dialog", { name: /Checkout/ });
    await expect(
      checkout.getByRole("button", { name: /^Pay deposit \$/ }),
    ).toBeVisible();
    await s.say(
      "An itemized quote. A deposit holds the booking; the balance waits until the customer approves the finished work. (Demo payments are simulated.)",
      4600,
    );
    await checkout.getByRole("button", { name: /^Pay deposit \$/ }).click();
    await expect(p).toHaveURL(/\/customer\/jobs\//);
    bookedJobId = new URL(p.url()).pathname.split("/").pop() ?? "";
    await expect(
      p.getByRole("heading", { level: 2, name: "Looking for Crew" }),
    ).toBeVisible();
    await s.say(
      "Booked. The job now goes out to verified cleaners near this hub.",
      3200,
    );
    await soft("tracker scroll", () => s.glide(500, 1600));
    await s.beat(1200);
    await s.finish();
  }

  // ── 2. A cleaner takes the job and documents every room ──────────────────
  {
    const s = await startSegment(browser, {
      name: "02-cleaner",
      kicker: "Cleaner · crew app",
      baseURL: base,
    });
    const p = s.page;
    await signInAs(p, "jordan");
    // The radar lists open jobs only when the demo database and the demo site are on the same release.
    // If it shows none (e.g. the database is ahead of the site), skip straight to a job in progress.
    const offers = p.getByRole("heading", { name: /\d+ offers? near you$/ });
    const hasOffers = await offers.waitFor({ timeout: 20_000 }).then(
      () => true,
      () => false,
    );
    await s.beat(500);
    s.markStart();
    if (!hasOffers)
      console.log(
        "[walkthrough] skipped: radar shows no open offers, starting at My Jobs",
      );
    if (hasOffers) {
      await s.say(
        "Cleaners see open jobs nearby, with the customer's room photos and their pay shown up front.",
        3800,
      );
      // From 1.x the radar hides the customer's name until a cleaner accepts, so follow the booked job by id.
      const card = bookedJobId
        ? p.locator(`[data-job-id="${bookedJobId}"]`)
        : offerCard(p, "Sam");
      await soft("show Sam's offer", () => s.show(card));
      await soft("details", async () => {
        await card.getByRole("button", { name: "Details" }).click();
        await expect(
          p.getByRole("dialog", { name: /'s Deep Clean$/ }),
        ).toBeVisible();
        await s.say(
          "Before accepting, a cleaner sees the area only. The street address and entry note stay hidden.",
          3600,
        );
        await p
          .getByRole("dialog", { name: /'s Deep Clean$/ })
          .getByRole("button", { name: "Close" })
          .click();
      });
      await card.getByRole("button", { name: /^Accept/ }).click();
      await expect(p).toHaveURL(/\/crew\/jobs\//);
      await expect(p.getByRole("heading", { level: 1 })).toBeVisible();
      await s.say(
        "Accepted. Now the cleaner gets the exact address and the entry note, private to this one job.",
        3400,
      );
      await soft("show entry note", () =>
        s.show(p.getByText("Entry instructions")),
      );
      await s.beat(1400);
    }

    await p
      .getByRole("navigation")
      .getByRole("link", { name: "My Jobs" })
      .click();
    await p
      .getByRole("link", { name: /Alex Rivera/ })
      .filter({ hasNotText: "Completed" })
      .first()
      .click();
    await expect(
      p.getByRole("heading", { level: 1, name: "Alex Rivera" }),
    ).toBeVisible();
    await s.say(
      "On a clean in progress, every room needs a Before and an After photo. The cleaner can't submit until all are done.",
      4000,
    );
    await soft("show checklist", () =>
      s.show(p.getByRole("heading", { level: 2, name: "Room checklist" })),
    );
    await s.beat(800);
    await p.getByRole("button", { name: /^Fast-Verify/ }).click();
    await s.say(
      "(In the demo, one tap fills in the photos and checklists.)",
      2200,
    );
    await expect(
      p.getByRole("button", { name: /^(Submit|Resubmit)/ }),
    ).toBeEnabled({ timeout: 60_000 });
    await soft("show submit", () =>
      s.show(p.getByRole("button", { name: /^(Submit|Resubmit)/ })),
    );
    await s.beat(900);
    await p.getByRole("button", { name: /^(Submit|Resubmit)/ }).click();
    await expect(topSheet(p)).toBeVisible();
    await s.say(
      "Sent to the customer for a walk-through. The cleaner's payout is pending until they approve.",
      3600,
    );
    await soft("close sheet", () =>
      topSheet(p).getByRole("button", { name: "Close" }).click(),
    );
    await s.beat(900);
    await s.finish();
  }

  // ── 3. A member approves the finished clean ──────────────────────────────
  {
    const s = await startSegment(browser, {
      name: "03-customer-approves",
      kicker: "Customer · walk-through",
      baseURL: base,
    });
    const p = s.page;
    await signInAs(p, "alex");
    s.markStart();
    await s.say(
      "Alex, a plan member, gets a walk-through as soon as the cleaner submits.",
      3000,
    );
    await p
      .getByRole("navigation")
      .getByRole("link", { name: "My Cleans" })
      .click();
    await p
      .getByRole("link", { name: /Walk-through ready: review & approve/ })
      .click();
    await expect(p.getByText("Walk through your home")).toBeVisible();
    await soft("show walk-through", () =>
      s.show(p.getByText("Walk through your home")),
    );
    await s.say(
      "Before and after photos, room by room. Approve, or flag a room for a free touch-up.",
      3800,
    );
    await soft("scroll rooms", () => s.glide(700, 2600));
    await s.beat(1200);
    await soft("scroll rooms 2", () => s.glide(700, 2600));
    const approve = p.getByRole("button", { name: /^Approve & pay balance/ });
    await soft("show approve", () => s.show(approve));
    await s.say(
      "Only when the customer is happy is the balance charged.",
      2600,
    );
    await approve.click();
    // From 1.x approving asks once more, with the exact balance on the button.
    const confirm = p.getByRole("button", { name: /^Confirm & pay \$/ });
    if (
      await confirm
        .waitFor({ timeout: 8_000 })
        .then(() => true)
        .catch(() => false)
    ) {
      await s.beat(900);
      await confirm.click();
    }
    await expect(p.getByText("Approved. Thanks!")).toBeVisible();
    await s.beat(600);
    await s.say(
      "Approved. The balance is charged and the cleaner's payout is released.",
      3200,
    );
    await soft("rating", async () => {
      const five = p.getByLabel("5 stars");
      await s.show(five);
      await five.click();
      await s.say(
        "The customer rates the cleaner, and can tip. Tips go 100% to the cleaner.",
        3200,
      );
      await p.getByRole("button", { name: "Send rating" }).click();
      await s.beat(1500);
    });
    await s.finish();
  }

  // ── 4. The cleaning company runs its hub ─────────────────────────────────
  {
    const s = await startSegment(browser, {
      name: "04-company-hub",
      kicker: "Cleaning company · hub console",
      baseURL: base,
    });
    const p = s.page;
    await signInAs(p, "owner");
    await s.beat(800);
    s.markStart();
    await s.say(
      "Each cleaning company runs its hub from one console. This is BrightClean, the first company on the platform.",
      4000,
    );
    await s.say(
      "Revenue, cleaner payouts, deposits held and the pipeline at a glance. (Six months of simulated demo data.)",
      3800,
    );
    await soft("jobs by status", async () => {
      await s.show(p.getByRole("heading", { name: "Jobs by status" }));
      await s.beat(1500);
    });
    await soft("demand map", async () => {
      await s.show(
        p.getByRole("heading", { name: "Where the demand is" }),
        1600,
      );
      await s.say(
        "The demand map shows where jobs cluster around each hub's free service radius.",
        3800,
      );
    });
    await soft("next hub", async () => {
      await s.show(p.getByText("Where to open the next hub"), 1400);
      await s.say(
        "It suggests where to open the next hub, and how much in travel fees that would save customers.",
        4200,
      );
    });

    await soft("hubs", async () => {
      await p
        .getByRole("navigation")
        .getByRole("link", { name: "Hubs", exact: true })
        .click();
      await p.waitForURL(/\/owner\/hubs/);
      await s.beat(1200);
      await s.say(
        "Hubs: each one has a free radius and a per-mile travel fee beyond it.",
        3400,
      );
    });
    await soft("crew", async () => {
      await p
        .getByRole("navigation")
        .getByRole("link", { name: "Crew", exact: true })
        .click();
      await p.waitForURL(/\/owner\/crew/);
      await s.beat(1000);
      await s.say(
        "Crew: the company invites its cleaners and tracks ID, background and insurance checks.",
        3600,
      );
      await s.glide(450, 1600);
    });
    await soft("pricing", async () => {
      await p
        .getByRole("navigation")
        .getByRole("link", { name: "Pricing", exact: true })
        .click();
      await expect(
        p.getByRole("heading", { level: 1, name: "Pricing & policies" }),
      ).toBeVisible();
      await s.say(
        "Pricing & policies: rates, deposit and cancellation rules. All fees shown are placeholders.",
        3800,
      );
      await s.glide(600, 2000);
    });
    await soft("jobs", async () => {
      await p
        .getByRole("navigation")
        .getByRole("link", { name: "Jobs", exact: true })
        .click();
      await expect(
        p.getByRole("heading", { level: 1, name: "All jobs" }),
      ).toBeVisible();
      await s.say(
        "Every job, with its photos, messages and payments, in one place.",
        3000,
      );
      await p
        .getByRole("button", { name: /^Alex Rivera / })
        .first()
        .click();
      await expect(
        p.getByRole("region", { name: "Manage this clean" }),
      ).toBeVisible();
      await s.beat(1200);
      await s.glide(500, 1800);
      await s.beat(1200);
    });
    await s.finish();
  }

  // Leave the shared demo on its seed for the next visitor.
  await resetDemoData(browser);
});
