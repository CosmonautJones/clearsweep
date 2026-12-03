import { TZDate } from "@date-fns/tz";

export const SERVICE_ZONE = "America/Detroit";
export const TIME_WINDOWS = [
  { key: "morning", label: "Morning", range: "8–11 AM", start: 8, end: 11 },
  { key: "midday", label: "Midday", range: "11 AM–2 PM", start: 11, end: 14 },
  { key: "afternoon", label: "Afternoon", range: "2–5 PM", start: 14, end: 17 },
  { key: "evening", label: "Evening", range: "5–8 PM", start: 17, end: 20 },
] as const;
type Win = (typeof TIME_WINDOWS)[number];
export type WindowKey = Win["key"];

/**
 * How far ahead a customer can book or move a clean. The database accepts arrival windows up to
 * 120 days out (`arrival_window_ok`); 90 keeps a margin and is about three months of calendar.
 */
export const BOOK_AHEAD_DAYS = 90;
/** Days shown in the quick-pick strip; the rest are reached through the month calendar. */
export const STRIP_DAYS = 14;

export function nextDays(n = 14, now = new Date()): Date[] {
  const local = new TZDate(now, SERVICE_ZONE);
  return Array.from({ length: n }, (_, i) => new TZDate(local.getFullYear(), local.getMonth(), local.getDate() + i, SERVICE_ZONE));
}

export function dayKey(date: Date) {
  const d = new TZDate(date, SERVICE_ZONE);
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].join("-");
}

function serviceHour(day: Date, hour: number) {
  const local = new TZDate(day, SERVICE_ZONE);
  return new TZDate(local.getFullYear(), local.getMonth(), local.getDate(), hour, 0, 0, SERVICE_ZONE);
}

export function windowAvailable(day: Date, window: Win, now = new Date()) {
  return serviceHour(day, window.start).getTime() > now.getTime();
}

export function firstOpenWindow(day: Date, now = new Date()): WindowKey | null {
  return TIME_WINDOWS.find(w => windowAvailable(day, w, now))?.key ?? null;
}

export function windowISO(day: Date, key: WindowKey) {
  const window = TIME_WINDOWS.find(w => w.key === key)!;
  return {
    start: new Date(serviceHour(day, window.start).getTime()).toISOString(),
    end: new Date(serviceHour(day, window.end).getTime()).toISOString(),
  };
}

/** Year and month (0-11) of a day in Michigan time. */
export function monthOf(date: Date): { year: number; month: number } {
  const d = new TZDate(date, SERVICE_ZONE);
  return { year: d.getFullYear(), month: d.getMonth() };
}

/**
 * The weeks of a month for a Sunday-first calendar grid, in Michigan time. Each week has seven
 * cells; a cell outside the month is null.
 */
export function monthGrid(year: number, month: number): (Date | null)[][] {
  const first = new TZDate(year, month, 1, SERVICE_ZONE);
  const length = new TZDate(year, month + 1, 0, SERVICE_ZONE).getDate();
  const cells: (Date | null)[] = Array.from({ length: first.getDay() }, () => null);
  for (let d = 1; d <= length; d++) cells.push(new TZDate(year, month, d, SERVICE_ZONE));
  while (cells.length % 7) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, i) => cells.slice(i * 7, i * 7 + 7));
}
