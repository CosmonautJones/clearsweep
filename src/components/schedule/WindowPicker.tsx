"use client";

import { useState } from "react";
import clsx from "clsx";
import { CalendarDays, Clock } from "lucide-react";
import { bookingHorizon } from "@/lib/monthGrid";
import { dayKey, TIME_WINDOWS, windowAvailable, type WindowKey } from "@/lib/schedule";
import { CalendarSheet } from "./CalendarSheet";
import { useMaxDaysAhead } from "./useMaxDaysAhead";

function Label({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="mb-1.5 flex items-baseline justify-between gap-2">
      <p className="text-sm font-extrabold">{children}</p>
      {hint && <p className="text-xs font-medium text-ink-3">{hint}</p>}
    </div>
  );
}

/**
 * Day strip + arrival-window grid (America/Detroit). Shared by the booking wizard and the
 * reschedule sheets, so a clean can only ever be moved to a slot it could have been booked in.
 * "More dates" at the end of the strip opens the month calendar for days further out, up to the
 * owner's booking horizon (`rate_card.max_days_ahead`).
 * Controlled: the parent owns `day` / `win` (see `windowForDay` in lib/ops for the day-change rule).
 */
export function WindowPicker({
  days,
  day,
  onDay,
  win,
  onWin,
  bleed = "-mx-4 px-4",
  disabled,
  notBefore,
}: {
  days: Date[];
  day: Date | null;
  onDay: (d: Date) => void;
  win: WindowKey | null;
  onWin: (w: WindowKey) => void;
  /** Negative margin + padding so the day strip scrolls edge to edge inside its container. */
  bleed?: string;
  disabled?: boolean;
  /** Earliest bookable start (rescheduling by a customer needs notice). Defaults to right now. */
  notBefore?: Date;
}) {
  const today = dayKey(new Date());
  const now = new Date();
  const earliest = notBefore && notBefore > now ? notBefore : now;
  const maxDays = useMaxDaysAhead();
  const latest = bookingHorizon(now, maxDays);
  const [calendar, setCalendar] = useState(false);
  // A day chosen in the calendar that the strip doesn't reach gets its own chip, so the choice stays visible.
  const extra = day && !days.some((d) => dayKey(d) === dayKey(day)) ? day : null;
  return (
    <div className="space-y-6">
      <div>
        <Label>Pick a day</Label>
        <div className={clsx("flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]", bleed)}>
          {[...days, ...(extra ? [extra] : [])].map((d) => {
            const k = dayKey(d);
            const on = !!day && dayKey(day) === k;
            const anyOpen = TIME_WINDOWS.some((w) => windowAvailable(d, w, earliest, latest));
            return (
              <button
                key={k}
                type="button"
                disabled={disabled || !anyOpen}
                onClick={() => onDay(d)}
                aria-pressed={on}
                className={clsx(
                  "flex w-[62px] shrink-0 flex-col items-center rounded-2xl border-2 py-2.5 transition active:scale-95 disabled:opacity-40",
                  on ? "border-brand bg-brand text-white" : "border-line bg-white text-ink",
                )}
              >
                <span className={clsx("text-[11px] font-semibold uppercase", on ? "text-white/80" : "text-ink-3")}>
                  {k === today ? "Today" : d.toLocaleDateString("en-US", { weekday: "short" })}
                </span>
                <span className="text-xl font-extrabold leading-tight">{d.getDate()}</span>
                <span className={clsx("text-[11px] font-medium", on ? "text-white/80" : "text-ink-3")}>
                  {d.toLocaleDateString("en-US", { month: "short" })}
                </span>
              </button>
            );
          })}
          <button
            type="button"
            disabled={disabled}
            onClick={() => setCalendar(true)}
            aria-haspopup="dialog"
            className="flex w-[62px] shrink-0 flex-col items-center justify-center gap-1 rounded-2xl border-2 border-dashed border-line bg-white py-2.5 text-ink-2 transition hover:border-ink-3 active:scale-95 disabled:opacity-40"
          >
            <CalendarDays className="h-5 w-5 text-brand" aria-hidden />
            <span className="text-[11px] font-bold leading-[1.15]">
              More
              <br />
              dates
            </span>
          </button>
        </div>
        <CalendarSheet
          open={calendar}
          onClose={() => setCalendar(false)}
          selected={day}
          onSelect={onDay}
          range={{ earliest, latest }}
          maxDays={maxDays}
        />
      </div>

      <div>
        <Label hint="Eastern time">Arrival window</Label>
        <div className="grid grid-cols-2 gap-2">
          {TIME_WINDOWS.map((w) => {
            const ok = day ? windowAvailable(day, w, earliest, latest) : false;
            const passed = day ? !windowAvailable(day, w, now) : true;
            const tooFar = day ? !passed && !windowAvailable(day, w, earliest, latest) && windowAvailable(day, w, earliest) : false;
            const on = win === w.key && ok;
            return (
              <button
                key={w.key}
                type="button"
                disabled={disabled || !ok}
                onClick={() => onWin(w.key)}
                aria-pressed={on}
                className={clsx(
                  "flex items-center gap-2 rounded-2xl border-2 px-3 py-3 text-left transition active:scale-[0.98] disabled:opacity-40",
                  on ? "border-brand bg-brand-soft" : "border-line bg-white",
                )}
              >
                <Clock className={clsx("h-4 w-4 shrink-0", on ? "text-brand" : "text-ink-3")} />
                <span>
                  <span className="block font-extrabold">{w.label}</span>
                  <span className="block text-xs text-ink-3">{ok ? w.range : passed ? "Passed" : tooFar ? "Too far out" : "Too soon"}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
