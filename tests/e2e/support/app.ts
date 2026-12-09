import { expect, test as base, type Browser, type Locator, type Page } from "@playwright/test";

/** The four seeded demo seats. Nobody signs up or types a password: the app signs these in itself. */
export type Role = "sam" | "alex" | "jordan" | "owner";

const SEATS: Record<Role, { landing: RegExp; menu: RegExp; home: RegExp }> = {
  sam: { landing: /Try a first clean/, menu: /^First-time customer/, home: /\/customer$/ },
  alex: { landing: /Continue as Customer/, menu: /^Customer Alex/, home: /\/customer$/ },
  jordan: { landing: /Continue as Cleaning Crew/, menu: /^Cleaning Crew/, home: /\/crew$/ },
  owner: { landing: /Continue as Business Owner/, menu: /^Business Owner/, home: /\/owner$/ },
};

/** Something only that seat's home screen shows once the account has loaded. */
function homeMarker(page: Page, role: Role): Locator {
  if (role === "sam") return page.getByRole("heading", { level: 1, name: "Sam", exact: true });
  if (role === "alex") return page.getByRole("heading", { level: 1, name: "Alex", exact: true });
  if (role === "owner") return page.getByRole("heading", { level: 1, name: "Business overview" });
  return page.getByRole("link", { name: "Radar", exact: true });
}

export const DAY_CHIP = /^(Today|Sun|Mon|Tue|Wed|Thu|Fri|Sat) \d{1,2} [A-Z][a-z]{2}$/;
export const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

export const amount = (text: string) => Number(text.replace(/[^0-9.]/g, ""));
export const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: n % 1 ? 2 : 0, maximumFractionDigits: 2 })}`;
export const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Sign in as a demo seat: from the landing page buttons when signed out, otherwise through the
 * role switcher in the header.
 */
export async function signInAs(page: Page, role: Role) {
  const seat = SEATS[role];
  await page.goto("/");
  const entry = page.getByRole("button", { name: seat.landing });
  const switcher = page.getByRole("button", { name: /^Switch demo role/ });
  await expect(entry.or(switcher)).toBeVisible();
  if (await entry.isVisible()) {
    await entry.click();
  } else {
    await switcher.click();
    const item = page.getByRole("menuitemradio", { name: seat.menu });
    if ((await item.getAttribute("aria-checked")) === "true") await page.keyboard.press("Escape");
    else await item.click();
  }
  await expect(page).toHaveURL(seat.home);
  await expect(homeMarker(page, role)).toBeVisible();
}

/** Demo menu → Reset demo data → Yes, reset. The app reloads itself when the seed is back. */
export async function resetDemo(page: Page) {
  await page.getByRole("button", { name: "Demo menu" }).click();
  const menu = page.getByRole("dialog", { name: "Demo settings" });
  await menu.getByRole("button", { name: "Reset demo data" }).click();
  const reloaded = page.waitForEvent("load", { timeout: 60_000 });
  await menu.getByRole("button", { name: "Yes, reset" }).click();
  await reloaded;
  await expect(menu).toBeHidden();
  await expect(page.getByRole("button", { name: "Demo menu" })).toBeVisible();
  await expect(page.getByRole("status").filter({ hasText: "Loading ScrubSite" })).toBeHidden();
}

/** Opens the header bell and returns the notifications sheet. */
export async function openBell(page: Page): Promise<Locator> {
  await page.getByRole("button", { name: /^Notifications/ }).click();
  const sheet = page.getByRole("dialog", { name: "Notifications" });
  await expect(sheet).toBeVisible();
  return sheet;
}

/** The bell shows an unread item with this title; tapping it lands on `opens`. */
export async function expectAlert(page: Page, title: string | RegExp, opens: RegExp, body?: RegExp) {
  const sheet = await openBell(page);
  const item = sheet.getByRole("button", { name: title }).first();
  await expect(item).toBeVisible();
  await expect(item).toContainText("Unread");
  if (body) await expect(item).toContainText(body);
  await item.click();
  await expect(page).toHaveURL(opens);
  await expect(sheet).toBeHidden();
}

export interface Booking {
  id: string;
  total: number;
  deposit: number;
  /** "Thu, Dec 3 · 8:00 AM–11:00 AM ET" exactly as the tracker shows it. */
  when: string;
}

/**
 * Sam's first booking, start to finish: address, entry note, the starter rooms with sample photos, a day
 * `daysAhead` from today and an arrival window, then the simulated deposit. Ends on the tracker.
 */
export async function bookBaseline(
  page: Page,
  opts: { address: string; entryNote?: string; daysAhead?: number; window?: "Morning" | "Midday" | "Afternoon" | "Evening" },
): Promise<Booking> {
  const { address, entryNote, daysAhead = 5, window = "Morning" } = opts;
  await page.getByRole("link", { name: "Home", exact: true }).click();
  await page.getByRole("link", { name: /Book my Baseline Deep Clean/ }).click();
  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await page.getByLabel("Service address").fill(address);
  if (entryNote) {
    await page.getByRole("button", { name: /Add entry instructions/ }).click();
    await page.getByLabel(/^Entry instructions/).fill(entryNote);
  }
  const next = page.getByRole("button", { name: "Continue", exact: true });
  await next.click();
  await expect(page.getByText("Step 2 of 4")).toBeVisible();
  await next.click();
  await expect(page.getByText("Step 3 of 4")).toBeVisible();
  // The rooms step starts from the bed and bath counts, Kitchen first.
  await expect(page.getByText(/We started this list from your/)).toBeVisible();
  await page.getByRole("button", { name: /Use sample photos/ }).click();
  await expect(page.getByRole("img", { name: "Overview of Kitchen" })).toBeVisible();
  await next.click();
  await expect(page.getByText("Step 4 of 4")).toBeVisible();
  await page.getByRole("button", { name: DAY_CHIP }).nth(daysAhead).click();
  await page.getByRole("button", { name: new RegExp(`^${window} `) }).click();
  await page.getByRole("button", { name: /^Continue ·/ }).click();

  const checkout = page.getByRole("dialog", { name: /Checkout/ });
  const pay = checkout.getByRole("button", { name: /^Pay deposit \$/ });
  await expect(pay).toBeVisible();
  const deposit = amount((await pay.textContent()) ?? "");
  const total = amount(/Clean total\s*(\$[\d,.]+)/.exec((await checkout.textContent()) ?? "")?.[1] ?? "");
  expect(total, "checkout shows the clean total").toBeGreaterThan(0);
  expect(deposit, "checkout shows the deposit").toBeGreaterThan(0);
  await pay.click();

  await expect(page).toHaveURL(new RegExp(`/customer/jobs/${UUID.source}$`));
  await expect(page.getByRole("heading", { level: 2, name: "Looking for Crew" })).toBeVisible();
  const when = (await page.getByRole("link", { name: "Add to calendar" }).locator("xpath=..").innerText())
    .replace("Add to calendar", "")
    .trim();
  return { id: UUID.exec(page.url())![0], total, deposit, when };
}

/** The Total / Deposit / Balance tiles on the customer's tracker. */
export function tile(page: Page, label: "Total" | "Deposit" | "Balance" | "Balance paid"): Locator {
  return page.getByRole("main").getByText(label, { exact: true }).locator("xpath=following-sibling::p[1]");
}

/** The radar offer card for a customer (cards carry no accessible name; `data-job-id` is the app's own hook). */
export function offerCard(page: Page, customerFirstName: string): Locator {
  return page.locator("[data-job-id]").filter({ has: page.getByText(customerFirstName, { exact: true }) });
}

/** One room's block in the customer's walk-through (name, slider, Looks great / Needs touch-up). */
export function walkThroughRoom(page: Page, room: string): Locator {
  return page
    .getByRole("main")
    .locator("div")
    .filter({ has: page.getByText(room, { exact: true }) })
    .filter({ has: page.getByRole("button", { name: "Looks great" }) })
    .last();
}

/** Owner → Jobs → that customer's job sheet. `row` narrows it when a customer has several jobs. */
export async function openOwnerJob(page: Page, customer: string, row?: RegExp): Promise<Locator> {
  await page.getByRole("link", { name: "Jobs", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "All jobs" })).toBeVisible();
  let button = page.getByRole("button", { name: new RegExp(`^${escapeRe(customer)} `) });
  if (row) button = button.filter({ hasText: row });
  await button.first().click();
  const manage = page.getByRole("region", { name: "Manage this clean" });
  await expect(manage).toBeVisible();
  return manage;
}

/** The sheet on top (sheets stack: a confirm opens over the job sheet). */
export const topSheet = (page: Page) => page.getByRole("dialog").last();

/** Demo shortcut on the crew job page: fills photos and checklists for every room. */
export async function fastVerify(page: Page) {
  await page.getByRole("button", { name: /^Fast-Verify/ }).click();
  await expect(page.getByRole("button", { name: /^(Submit|Resubmit)/ })).toBeEnabled({ timeout: 60_000 });
}

/** No sideways scrolling at the phone width the suite runs at, nor on a small 320px phone. */
export async function expectNoHorizontalOverflow(page: Page, widths: number[] = [390, 320]) {
  const original = page.viewportSize() ?? { width: 390, height: 844 };
  try {
    for (const width of widths) {
      await page.setViewportSize({ width, height: original.height });
      await expect
        .poll(
          () => page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth) - window.innerWidth),
          { message: `page scrolls sideways at ${width}px: ${new URL(page.url()).pathname}`, timeout: 5_000 },
        )
        .toBeLessThanOrEqual(0);
    }
  } finally {
    await page.setViewportSize(original);
  }
}

/** A fresh browser context (one person's phone), signed in as `role`, using the project's settings. */
export async function openAs(browser: Browser, role: Role): Promise<Page> {
  const use = base.info().project.use;
  const context = await browser.newContext({
    baseURL: use.baseURL,
    viewport: use.viewport,
    hasTouch: use.hasTouch,
    isMobile: use.isMobile,
    timezoneId: use.timezoneId,
    serviceWorkers: use.serviceWorkers,
  });
  context.setDefaultTimeout(use.actionTimeout ?? 20_000);
  context.setDefaultNavigationTimeout(use.navigationTimeout ?? 45_000);
  const page = await context.newPage();
  await signInAs(page, role);
  return page;
}

/** Restore the seed through the UI: every spec file starts with this. */
export async function resetDemoData(browser: Browser) {
  const page = await openAs(browser, "owner");
  await resetDemo(page);
  await page.context().close();
}

export const test = base.extend<{ as: (role: Role) => Promise<Page> }>({
  /**
   * `await as("jordan")` opens a separate signed-in phone for that person. When the test body
   * passes, every page still open is checked for sideways scrolling at 390px and 320px.
   */
  as: async ({ browser }, provide, testInfo) => {
    const pages: Page[] = [];
    await provide(async (role) => {
      const page = await openAs(browser, role);
      pages.push(page);
      return page;
    });
    try {
      if (testInfo.status === testInfo.expectedStatus) {
        for (const page of pages) if (!page.isClosed()) await expectNoHorizontalOverflow(page);
      }
    } finally {
      for (const page of pages) await page.context().close();
    }
  },
});

export { expect };
