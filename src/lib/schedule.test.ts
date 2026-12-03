import { describe, expect, it } from "vitest";
import { BOOK_AHEAD_DAYS, dayKey, firstOpenWindow, monthGrid, monthOf, nextDays, windowISO } from "./schedule";
import { windowLabel } from "./format";

describe("BrightClean arrival windows", () => {
  it("keeps the Michigan date when UTC rolls over", () => {
    const days = nextDays(2, new Date("2026-11-28T02:30:00Z"));
    expect(days.map(dayKey)).toEqual(["2026-11-27", "2026-11-28"]);
    expect(firstOpenWindow(days[0], new Date("2026-11-28T02:30:00Z"))).toBeNull();
  });
  it.each([
    ["2026-03-07T17:00:00Z", "2026-03-08T12:00:00.000Z"],
    ["2026-10-31T17:00:00Z", "2026-11-01T13:00:00.000Z"],
  ])("keeps morning at 8 AM across the clock change after %s", (now, expected) => {
    const day = nextDays(2, new Date(now))[1];
    const { start, end } = windowISO(day, "morning");
    expect(start).toBe(expected);
    expect(windowLabel(start, end)).toContain("8:00 AM–11:00 AM ET");
    expect(firstOpenWindow(day, new Date(start))).toBe("midday");
  });
});

describe("booking calendar", () => {
  it("lays out December 2026 from Tuesday the 1st, Sunday first", () => {
    const weeks = monthGrid(2026, 11);
    expect(weeks).toHaveLength(5);
    expect(weeks[0].slice(0, 2)).toEqual([null, null]);
    expect(dayKey(weeks[0][2]!)).toBe("2026-12-1");
    expect(dayKey(weeks[4][4]!)).toBe("2026-12-31");
    expect(weeks[4][5]).toBeNull();
    expect(weeks.flat().filter(Boolean)).toHaveLength(31);
  });
  it("handles a February that fits four rows and a leap year", () => {
    expect(monthGrid(2026, 1)).toHaveLength(4); // Feb 1 2026 is a Sunday
    expect(monthGrid(2028, 1).flat().filter(Boolean)).toHaveLength(29);
  });
  it("keeps every cell on its Michigan date across the spring clock change", () => {
    const days = monthGrid(2027, 2).flat().filter((d): d is Date => d !== null);
    expect(days.map(dayKey)).toEqual(Array.from({ length: 31 }, (_, i) => `2027-3-${i + 1}`));
  });
  it("reads the month in Michigan time, not UTC", () => {
    expect(monthOf(new Date("2027-01-01T03:00:00Z"))).toEqual({ year: 2026, month: 11 });
  });
  it("books up to about three months ahead, inside the database's 120-day limit", () => {
    const now = new Date("2026-12-03T20:00:00Z");
    const days = nextDays(BOOK_AHEAD_DAYS, now);
    expect(days).toHaveLength(BOOK_AHEAD_DAYS);
    expect(days.at(-1)!.getTime() - now.getTime()).toBeLessThan(120 * 86_400_000);
  });
});
