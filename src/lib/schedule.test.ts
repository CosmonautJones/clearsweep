import { describe, expect, it } from "vitest";
import { dayKey, firstOpenWindow, nextDays, windowISO } from "./schedule";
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
