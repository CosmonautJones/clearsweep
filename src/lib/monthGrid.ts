// Pure date rules for the month calendar (America/Detroit). No React in here: unit-tested in monthGrid.test.ts.
import { TZDate } from "@date-fns/tz";
import { SERVICE_ZONE, TIME_WINDOWS, dayKey, windowAvailable } from "./schedule";

export const DEFAULT_MAX_DAYS_AHEAD = 90;
export const MIN_DAYS_AHEAD = 14;
export const MAX_DAYS_AHEAD = 365;

/** The owner's "days ahead customers can book" setting, or the default when the database has none. */
export function maxDaysAhead(value: unknown): number {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) return DEFAULT_MAX_DAYS_AHEAD;
  return Math.min(MAX_DAYS_AHEAD, Math.max(MIN_DAYS_AHEAD, Math.round(n)));
}

/** Midnight (Detroit) of a calendar date. `month` is 0-based; out-of-range days roll over like Date. */
export function serviceDay(year: number, month: number, day: number): Date {
  return new TZDate(year, month, day, SERVICE_ZONE);
}

/** The Detroit calendar date a moment falls on. */
export function serviceDayOf(date: Date): Date {
  const d = new TZDate(date, SERVICE_ZONE);
  return serviceDay(d.getFullYear(), d.getMonth(), d.getDate());
}

/** Detroit calendar parts of a moment. */
export function partsOf(date: Date): { year: number; month: number; day: number; weekday: number } {
  const d = new TZDate(date, SERVICE_ZONE);
  return { year: d.getFullYear(), month: d.getMonth(), day: d.getDate(), weekday: d.getDay() };
}

/** Calendar-day arithmetic that stays on midnight across clock changes. */
export function addDays(day: Date, n: number): Date {
  const p = partsOf(day);
  return serviceDay(p.year, p.month, p.day + n);
}

/**
 * The last moment a clean may start: the end of the Detroit calendar day `days` after today's. The
 * database counts the same way (whole days, inclusive), so the calendar's last open day and the
 * server agree all day long.
 */
export function bookingHorizon(now: Date, days: number): Date {
  return new Date(addDays(serviceDayOf(now), days + 1).getTime() - 1);
}

/** `dayKey` back to a date ("2026-12-3"); null when it isn't a real calendar date. */
export function dayFromKey(key: string | null | undefined): Date | null {
  const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(key ?? "");
  if (!m) return null;
  const day = serviceDay(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return dayKey(day) === `${Number(m[1])}-${Number(m[2])}-${Number(m[3])}` ? day : null;
}

export interface MonthRef {
  year: number;
  /** 0-based. */
  month: number;
}
export const monthOf = (date: Date): MonthRef => {
  const p = partsOf(date);
  return { year: p.year, month: p.month };
};
export const monthIndex = (m: MonthRef) => m.year * 12 + m.month;
export const addMonths = (m: MonthRef, n: number): MonthRef => {
  const i = monthIndex(m) + n;
  return { year: Math.floor(i / 12), month: ((i % 12) + 12) % 12 };
};
export const sameMonth = (a: MonthRef, b: MonthRef) => monthIndex(a) === monthIndex(b);

/** Weeks (Sunday first) of a month; cells outside the month are null. */
export function monthWeeks({ year, month }: MonthRef): (Date | null)[][] {
  const first = serviceDay(year, month, 1);
  const lead = partsOf(first).weekday;
  const count = partsOf(serviceDay(year, month + 1, 0)).day;
  const cells: (Date | null)[] = [
    ...Array.from({ length: lead }, () => null),
    ...Array.from({ length: count }, (_, i) => serviceDay(year, month, i + 1)),
  ];
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, w) => cells.slice(w * 7, w * 7 + 7));
}

/** What limits the calendar: nothing starts at or before `earliest`, or after `latest`. */
export interface BookingRange {
  earliest: Date;
  latest: Date;
}

/** A day can be picked when at least one of its arrival windows is still bookable. */
export function dayOpen(day: Date, range: BookingRange): boolean {
  return TIME_WINDOWS.some((w) => windowAvailable(day, w, range.earliest, range.latest));
}

/** The first and last months the calendar can page to. */
export function monthBounds(range: BookingRange): { first: MonthRef; last: MonthRef } {
  const first = monthOf(range.earliest);
  const last = monthOf(range.latest);
  return { first, last: monthIndex(last) < monthIndex(first) ? first : last };
}

/** First open day on or after `from` (searching forward `step` = 1) or on or before it (`step` = -1). */
export function nearestOpenDay(from: Date, step: 1 | -1, range: BookingRange): Date | null {
  const lo = serviceDayOf(range.earliest).getTime();
  const hi = serviceDayOf(range.latest).getTime();
  for (let d = from; d.getTime() >= lo && d.getTime() <= hi; d = addDays(d, step)) if (dayOpen(d, range)) return d;
  return null;
}

/** The day the calendar should focus first: the chosen day when it is open, else the first open day. */
export function initialFocus(selected: Date | null, range: BookingRange): Date | null {
  if (selected && dayOpen(selected, range)) return serviceDayOf(selected);
  return nearestOpenDay(serviceDayOf(range.earliest), 1, range);
}

export type GridKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End" | "PageUp" | "PageDown";
export const isGridKey = (k: string): k is GridKey =>
  ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(k);

/**
 * Where a key moves the focused day. Days that cannot be booked are never focused: left / right skip
 * to the next open day, up / down keep the weekday and skip whole weeks, Home / End go to the first /
 * last open day of the week, Page Up / Down keep the date in the previous / next month (or the nearest
 * open day to it). Returns the same day when there is nowhere to go.
 */
export function moveFocus(day: Date, key: GridKey, range: BookingRange): Date {
  const lo = serviceDayOf(range.earliest).getTime();
  const hi = serviceDayOf(range.latest).getTime();
  const inside = (d: Date) => d.getTime() >= lo && d.getTime() <= hi;
  const walk = (step: number): Date => {
    for (let d = addDays(day, step); inside(d); d = addDays(d, step)) if (dayOpen(d, range)) return d;
    return day;
  };
  switch (key) {
    case "ArrowLeft":
      return walk(-1);
    case "ArrowRight":
      return walk(1);
    case "ArrowUp":
      return walk(-7);
    case "ArrowDown":
      return walk(7);
    case "Home":
    case "End": {
      const weekday = partsOf(day).weekday;
      const order = key === "Home" ? [...Array(weekday).keys()].map((i) => i - weekday) : [...Array(6 - weekday).keys()].map((i) => 6 - weekday - i);
      for (const offset of order) {
        const d = addDays(day, offset);
        if (inside(d) && dayOpen(d, range)) return d;
      }
      return day;
    }
    case "PageUp":
    case "PageDown": {
      const p = partsOf(day);
      const target = addMonths({ year: p.year, month: p.month }, key === "PageUp" ? -1 : 1);
      const last = partsOf(serviceDay(target.year, target.month + 1, 0)).day;
      const want = serviceDay(target.year, target.month, Math.min(p.day, last));
      const clamped = want.getTime() < lo ? serviceDayOf(range.earliest) : want.getTime() > hi ? serviceDayOf(range.latest) : want;
      const found = nearestOpenDay(clamped, key === "PageUp" ? 1 : -1, range) ?? nearestOpenDay(clamped, key === "PageUp" ? -1 : 1, range);
      return found ?? day;
    }
  }
}

const LONG = new Intl.DateTimeFormat("en-US", { timeZone: SERVICE_ZONE, weekday: "long", month: "long", day: "numeric", year: "numeric" });
const MONTH = new Intl.DateTimeFormat("en-US", { timeZone: SERVICE_ZONE, month: "long", year: "numeric" });
/** "Thursday, December 3, 2026". */
export const longDate = (day: Date) => LONG.format(new Date(day.getTime()));
/** "December 2026". */
export const monthTitle = (m: MonthRef) => MONTH.format(new Date(serviceDay(m.year, m.month, 1).getTime()));
