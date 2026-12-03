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

/**
 * A window can be booked when it starts after `now` and, when a booking horizon is given, no later
 * than `latest` (see `bookingHorizon` in lib/monthGrid).
 */
export function windowAvailable(day: Date, window: Win, now = new Date(), latest?: Date | null) {
  const start = serviceHour(day, window.start).getTime();
  return start > now.getTime() && (!latest || start <= latest.getTime());
}

export function firstOpenWindow(day: Date, now = new Date(), latest?: Date | null): WindowKey | null {
  return TIME_WINDOWS.find(w => windowAvailable(day, w, now, latest))?.key ?? null;
}

export function windowISO(day: Date, key: WindowKey) {
  const window = TIME_WINDOWS.find(w => w.key === key)!;
  return {
    start: new Date(serviceHour(day, window.start).getTime()).toISOString(),
    end: new Date(serviceHour(day, window.end).getTime()).toISOString(),
  };
}
