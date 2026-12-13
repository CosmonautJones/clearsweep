import { describe, expect, it } from "vitest";
import { isoDateOf, openWindows, slotStart } from "./availability";

// Monday 14 Dec 2026, 8:00 AM in Detroit (UTC-5).
const now = new Date("2026-12-14T13:00:00Z");

describe("open arrival windows", () => {
  it("starts today, skips windows that have started and marks rush windows", () => {
    const r = openWindows({ now, days: 2, maxDays: 90, rushHours: 24 });
    expect(r.days.map((d) => d.date)).toEqual(["2026-12-14", "2026-12-15"]);
    expect(r.days[0].weekday).toBe("Monday");
    expect(r.days[0].windows.map((w) => w.window)).toEqual(["midday", "afternoon", "evening"]);
    expect(r.days[0].windows.every((w) => w.rush)).toBe(true);
    const tue = r.days[1].windows;
    expect(tue.map((w) => [w.window, w.rush])).toEqual([
      ["morning", false],
      ["midday", false],
      ["afternoon", false],
      ["evening", false],
    ]);
    expect(tue[0]).toMatchObject({ label: "Morning, 8–11 AM", start: "2026-12-15T13:00:00.000Z", end: "2026-12-15T16:00:00.000Z" });
  });

  it("caps a call at 14 days and stops at the booking horizon", () => {
    expect(openWindows({ now, days: 50, maxDays: 90, rushHours: 24 }).days).toHaveLength(14);
    const r = openWindows({ now, from: "2027-03-12", days: 14, maxDays: 90, rushHours: 24 });
    expect(r.last_bookable_date).toBe("2027-03-14");
    expect(r.days.map((d) => d.date)).toEqual(["2027-03-12", "2027-03-13", "2027-03-14"]);
  });

  it("ignores a start date in the past", () => {
    expect(openWindows({ now, from: "2026-01-01", days: 1, maxDays: 90, rushHours: 24 }).days[0].date).toBe("2026-12-14");
  });

  it("keeps local times across the March clock change", () => {
    const r = openWindows({ now, from: "2027-03-15", days: 1, maxDays: 365, rushHours: 24 });
    expect(r.days[0].windows[0].start).toBe("2027-03-15T12:00:00.000Z"); // 8 AM EDT
  });

  it("gives a window's start only while it can be booked", () => {
    expect(slotStart({ date: "2026-12-15", window: "morning" }, { now, maxDays: 90 })).toBe("2026-12-15T13:00:00.000Z");
    expect(slotStart({ date: "2026-12-14", window: "morning" }, { now, maxDays: 90 })).toBeNull();
    expect(slotStart({ date: "2027-06-01", window: "morning" }, { now, maxDays: 90 })).toBeNull();
    expect(slotStart({ date: "2026-02-30", window: "morning" }, { now, maxDays: 90 })).toBeNull();
    expect(slotStart({ date: "2026-12-15", window: "night" }, { now, maxDays: 90 })).toBeNull();
  });

  it("writes dates as YYYY-MM-DD", () => {
    expect(isoDateOf(new Date("2026-12-04T15:00:00Z"))).toBe("2026-12-04");
  });
});
