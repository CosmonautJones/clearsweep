import { describe, expect, it } from "vitest";
import { dayKey, firstOpenWindow, TIME_WINDOWS, windowAvailable, windowISO } from "./schedule";
import {
  addDays,
  addMonths,
  bookingHorizon,
  dayFromKey,
  dayOpen,
  initialFocus,
  longDate,
  maxDaysAhead,
  monthBounds,
  monthTitle,
  monthWeeks,
  moveFocus,
  nearestOpenDay,
  serviceDay,
  serviceDayOf,
  type BookingRange,
} from "./monthGrid";

const keys = (week: (Date | null)[]) => week.map((d) => (d ? dayKey(d) : null));
const range = (now: string, days = 90, noticeHours = 0): BookingRange => {
  const n = new Date(now);
  return { earliest: new Date(n.getTime() + noticeHours * 3_600_000), latest: bookingHorizon(n, days) };
};

describe("booking horizon setting", () => {
  it("defaults to 90 and stays inside 14..365", () => {
    expect(maxDaysAhead(undefined)).toBe(90);
    expect(maxDaysAhead(null)).toBe(90);
    expect(maxDaysAhead("")).toBe(90);
    expect(maxDaysAhead("abc")).toBe(90);
    expect(maxDaysAhead(NaN)).toBe(90);
    expect(maxDaysAhead(60)).toBe(60);
    expect(maxDaysAhead("120")).toBe(120);
    expect(maxDaysAhead(3)).toBe(14);
    expect(maxDaysAhead(9999)).toBe(365);
  });
});

describe("month grid (America/Detroit)", () => {
  it("lays December 2026 out Sunday first, padded to whole weeks", () => {
    const weeks = monthWeeks({ year: 2026, month: 11 });
    expect(weeks).toHaveLength(5);
    expect(keys(weeks[0])).toEqual([null, null, "2026-12-1", "2026-12-2", "2026-12-3", "2026-12-4", "2026-12-5"]);
    expect(keys(weeks[4])).toEqual(["2026-12-27", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31", null, null]);
  });
  it("handles a month that starts on Sunday, a six-week month and leap February", () => {
    expect(keys(monthWeeks({ year: 2026, month: 1 })[0])[0]).toBe("2026-2-1");
    expect(monthWeeks({ year: 2026, month: 1 })).toHaveLength(4);
    expect(monthWeeks({ year: 2027, month: 4 })).toHaveLength(6); // May 2027 starts on a Saturday
    expect(monthWeeks({ year: 2028, month: 1 }).flat().filter(Boolean)).toHaveLength(29);
  });
  it("keeps every cell on Detroit midnight through both clock changes", () => {
    for (const month of [2, 10]) {
      const days = monthWeeks({ year: 2026, month }).flat().filter((d): d is Date => !!d);
      expect(days.map((d) => new Intl.DateTimeFormat("en-US", { timeZone: "America/Detroit", hour: "2-digit", hourCycle: "h23" }).format(new Date(d.getTime())))).toEqual(days.map(() => "00"));
      expect(new Set(days.map(dayKey)).size).toBe(days.length);
    }
  });
  it("pages across a year edge", () => {
    expect(addMonths({ year: 2026, month: 11 }, 1)).toEqual({ year: 2027, month: 0 });
    expect(addMonths({ year: 2027, month: 0 }, -1)).toEqual({ year: 2026, month: 11 });
    expect(monthTitle({ year: 2027, month: 0 })).toBe("January 2027");
  });
  it("uses the Detroit date, not the UTC one", () => {
    // 02:30 UTC on Dec 1 is still Nov 30 in Michigan.
    expect(dayKey(serviceDayOf(new Date("2026-12-01T02:30:00Z")))).toBe("2026-11-30");
    expect(monthBounds(range("2026-12-01T02:30:00Z", 14)).first).toEqual({ year: 2026, month: 10 });
    expect(longDate(serviceDay(2026, 11, 3))).toBe("Thursday, December 3, 2026");
  });
  it("adds days across month ends and clock changes without drifting", () => {
    expect(dayKey(addDays(serviceDay(2026, 0, 31), 1))).toBe("2026-2-1");
    expect(dayKey(addDays(serviceDay(2026, 2, 7), 1))).toBe("2026-3-8");
    expect(dayKey(addDays(serviceDay(2026, 2, 8), 1))).toBe("2026-3-9");
    expect(dayKey(addDays(serviceDay(2026, 10, 1), 7))).toBe("2026-11-8");
    expect(dayKey(addDays(serviceDay(2027, 0, 1), -1))).toBe("2026-12-31");
  });
  it("reads a saved day key back, and refuses dates that do not exist", () => {
    expect(dayKey(dayFromKey("2027-1-15")!)).toBe("2027-1-15");
    expect(windowISO(dayFromKey("2026-12-25")!, "morning").start).toBe("2026-12-25T13:00:00.000Z");
    for (const bad of ["2026-2-30", "2026-13-1", "tomorrow", "", null, undefined]) expect(dayFromKey(bad)).toBeNull();
  });
});

describe("which days can be picked", () => {
  // Thursday Dec 3 2026, 3 PM in Detroit.
  const NOW = "2026-12-03T20:00:00Z";
  it("keeps today while one window is still ahead, and closes it after the last one starts", () => {
    expect(dayOpen(serviceDay(2026, 11, 3), range(NOW))).toBe(true); // evening (5 PM) is left
    expect(dayOpen(serviceDay(2026, 11, 3), range("2026-12-03T22:00:00Z"))).toBe(false); // exactly 5 PM
    expect(dayOpen(serviceDay(2026, 11, 2), range(NOW))).toBe(false);
  });
  it("applies a customer's notice period", () => {
    const r = range(NOW, 90, 24);
    expect(dayOpen(serviceDay(2026, 11, 3), r)).toBe(false);
    expect(dayOpen(serviceDay(2026, 11, 4), r)).toBe(true); // Friday evening only
    expect(firstOpenWindow(serviceDay(2026, 11, 4), r.earliest, r.latest)).toBe("evening");
  });
  it("caps the calendar at the booking horizon", () => {
    const r = range(NOW, 30); // last bookable day: Jan 2 2027, all of it
    expect(dayOpen(serviceDay(2027, 0, 1), r)).toBe(true);
    expect(dayOpen(serviceDay(2027, 0, 2), r)).toBe(true);
    expect(dayOpen(serviceDay(2027, 0, 3), r)).toBe(false);
    // Whole Detroit days, counted like the database: every window of the last day, none of the next.
    const open = (d: Date) => TIME_WINDOWS.filter((w) => windowAvailable(d, w, r.earliest, r.latest)).map((w) => w.key);
    expect(open(serviceDay(2027, 0, 2))).toEqual(["morning", "midday", "afternoon", "evening"]);
    expect(open(serviceDay(2027, 0, 3))).toEqual([]);
    // The count does not depend on the time of day, nor on the UTC date having rolled over.
    expect(dayKey(bookingHorizon(new Date("2026-12-03T05:00:00Z"), 30))).toBe("2027-1-2");
    expect(dayKey(bookingHorizon(new Date("2026-12-04T04:59:59Z"), 30))).toBe("2027-1-2");
    expect(dayKey(bookingHorizon(new Date("2026-12-04T05:00:00Z"), 30))).toBe("2027-1-3");
    // Across the spring clock change the last day is still a whole day.
    expect(bookingHorizon(new Date("2026-03-01T15:00:00Z"), 14).toISOString()).toBe("2026-03-16T03:59:59.999Z");
    expect(monthBounds(r)).toEqual({ first: { year: 2026, month: 11 }, last: { year: 2027, month: 0 } });
  });
  it("gives 90 days by default and a single month when the horizon is short", () => {
    expect(monthBounds(range(NOW)).last).toEqual({ year: 2027, month: 2 });
    expect(dayOpen(serviceDay(2027, 2, 3), range(NOW))).toBe(true);
    expect(dayOpen(serviceDay(2027, 2, 4), range(NOW))).toBe(false);
    expect(monthBounds(range("2026-12-01T15:00:00Z", 14))).toEqual({ first: { year: 2026, month: 11 }, last: { year: 2026, month: 11 } });
  });
  it("finds the nearest open day in either direction, or none", () => {
    const r = range("2026-12-03T22:00:00Z", 30);
    expect(dayKey(nearestOpenDay(serviceDay(2026, 11, 3), 1, r)!)).toBe("2026-12-4");
    expect(nearestOpenDay(serviceDay(2026, 11, 3), -1, r)).toBeNull();
    expect(dayKey(nearestOpenDay(serviceDay(2027, 0, 2), -1, r)!)).toBe("2027-1-2");
    const never: BookingRange = { earliest: new Date("2026-12-10T00:00:00Z"), latest: new Date("2026-12-01T00:00:00Z") };
    expect(nearestOpenDay(serviceDay(2026, 11, 9), 1, never)).toBeNull();
    expect(initialFocus(null, never)).toBeNull();
  });
  it("starts on the chosen day when it is open, else on the first open day", () => {
    const r = range("2026-12-03T22:00:00Z", 30);
    expect(dayKey(initialFocus(serviceDay(2026, 11, 20), r)!)).toBe("2026-12-20");
    expect(dayKey(initialFocus(serviceDay(2026, 11, 3), r)!)).toBe("2026-12-4");
    expect(dayKey(initialFocus(null, r)!)).toBe("2026-12-4");
  });
});

describe("arrow keys", () => {
  // 6 PM Thursday Dec 3: today is closed. Horizon 30 days → last open day Sat Jan 2 2027.
  const r = range("2026-12-03T23:00:00Z", 30);
  const go = (y: number, m: number, d: number, key: Parameters<typeof moveFocus>[1]) => dayKey(moveFocus(serviceDay(y, m, d), key, r));
  it("moves a day or a week at a time", () => {
    expect(go(2026, 11, 10, "ArrowRight")).toBe("2026-12-11");
    expect(go(2026, 11, 10, "ArrowLeft")).toBe("2026-12-9");
    expect(go(2026, 11, 10, "ArrowDown")).toBe("2026-12-17");
    expect(go(2026, 11, 17, "ArrowUp")).toBe("2026-12-10");
  });
  it("crosses month and year edges", () => {
    expect(go(2026, 11, 31, "ArrowRight")).toBe("2027-1-1");
    expect(go(2027, 0, 1, "ArrowLeft")).toBe("2026-12-31");
    expect(go(2026, 11, 26, "ArrowDown")).toBe("2027-1-2");
  });
  it("never lands on a day that cannot be booked", () => {
    expect(go(2026, 11, 4, "ArrowLeft")).toBe("2026-12-4"); // today is closed
    expect(go(2026, 11, 8, "ArrowUp")).toBe("2026-12-8"); // Dec 1 is in the past
    expect(go(2027, 0, 2, "ArrowRight")).toBe("2027-1-2"); // past the horizon
    expect(go(2026, 11, 30, "ArrowDown")).toBe("2026-12-30");
  });
  it("Home and End stay inside the week and inside the open days", () => {
    expect(go(2026, 11, 9, "Home")).toBe("2026-12-6");
    expect(go(2026, 11, 9, "End")).toBe("2026-12-12");
    expect(go(2026, 11, 5, "Home")).toBe("2026-12-4"); // Sun-Thu of that week are closed
    expect(go(2026, 11, 31, "End")).toBe("2027-1-2");
    expect(go(2026, 11, 12, "End")).toBe("2026-12-12");
  });
  it("Page Up and Page Down keep the date, clamped to the open days", () => {
    expect(go(2026, 11, 2 + 8, "PageDown")).toBe("2027-1-2"); // Jan 10 is past the horizon
    expect(go(2027, 0, 1, "PageUp")).toBe("2026-12-4"); // Dec 1 has passed
    expect(go(2027, 0, 2, "PageDown")).toBe("2027-1-2");
    const wide = range("2026-12-03T23:00:00Z", 120);
    expect(dayKey(moveFocus(serviceDay(2027, 0, 31), "PageDown", wide))).toBe("2027-2-28");
    expect(dayKey(moveFocus(serviceDay(2027, 0, 15), "PageUp", wide))).toBe("2026-12-15");
  });
});
