import { SERVICE_ZONE, TIME_WINDOWS, dayKey, windowAvailable, windowISO, type WindowKey } from "@/lib/schedule";
import { addDays, bookingHorizon, dayFromKey, maxDaysAhead, serviceDayOf } from "@/lib/monthGrid";
import { dayKeyOf } from "./link";

/**
 * 1.10.0: the arrival windows an AI assistant can offer its customer. These are the same windows the
 * booking screen offers (four a day, America/Detroit), from now up to the owner's booking horizon.
 * A cleaner picks the clean up after it is booked, so an open window is one the customer can ask
 * for, not a cleaner already held; the booking screen and the database still have the final word.
 */

export interface OpenWindow {
  date: string; // YYYY-MM-DD, America/Detroit
  window: WindowKey;
  label: string; // "Morning, 8–11 AM"
  start: string; // ISO 8601 (UTC)
  end: string;
  rush: boolean; // starts inside the rush hours: a rush fee applies
}

export interface OpenDay {
  date: string;
  weekday: string;
  windows: OpenWindow[];
}

const WEEKDAY = new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: SERVICE_ZONE });

/** dayKey ("2026-12-3") → ISO date ("2026-12-03"). */
export function isoDateOf(day: Date): string {
  const [y, m, d] = dayKey(day).split("-").map(Number);
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** An ISO date as a Detroit calendar day, or null when it isn't a real date. */
export function dayOfIso(iso: string): Date | null {
  return dayFromKey(dayKeyOf(iso));
}

export function openWindows(opts: {
  now?: Date;
  from?: string | null;
  days: number;
  maxDays: unknown;
  rushHours: number;
}): { days: OpenDay[]; last_bookable_date: string } {
  const now = opts.now ?? new Date();
  const latest = bookingHorizon(now, maxDaysAhead(opts.maxDays));
  const today = serviceDayOf(now);
  const fromDay = opts.from ? dayOfIso(opts.from) : null;
  const first = fromDay && fromDay.getTime() > today.getTime() ? fromDay : today;
  const rushUntil = now.getTime() + Math.max(0, opts.rushHours) * 3_600_000;
  const out: OpenDay[] = [];
  for (let i = 0; i < Math.min(14, Math.max(1, opts.days)); i++) {
    const day = addDays(first, i);
    if (day.getTime() > latest.getTime()) break;
    const windows: OpenWindow[] = [];
    for (const w of TIME_WINDOWS) {
      if (!windowAvailable(day, w, now, latest)) continue;
      const iso = windowISO(day, w.key);
      windows.push({
        date: isoDateOf(day),
        window: w.key,
        label: `${w.label}, ${w.range}`,
        start: iso.start,
        end: iso.end,
        rush: new Date(iso.start).getTime() < rushUntil,
      });
    }
    out.push({ date: isoDateOf(day), weekday: WEEKDAY.format(day), windows });
  }
  return { days: out, last_bookable_date: isoDateOf(serviceDayOf(latest)) };
}

/** The start of one window, or null when that date and window can't be booked right now. */
export function slotStart(
  slot: { date: string; window: string },
  opts: { now?: Date; maxDays: unknown },
): string | null {
  const now = opts.now ?? new Date();
  const day = dayOfIso(slot.date);
  const w = TIME_WINDOWS.find((x) => x.key === slot.window);
  if (!day || !w) return null;
  if (!windowAvailable(day, w, now, bookingHorizon(now, maxDaysAhead(opts.maxDays)))) return null;
  return windowISO(day, w.key).start;
}
