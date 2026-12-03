"use client";

import { useMemo, useState } from "react";
import clsx from "clsx";
import { CalendarDays, ChevronLeft, ChevronRight, Clock } from "lucide-react";
import { dayKey, monthGrid, monthOf, STRIP_DAYS, TIME_WINDOWS, windowAvailable, type WindowKey } from "@/lib/schedule";

function Label({ children, hint }: { children: React.ReactNode; hint?: React.ReactNode }) {
  return (
    <div className="mb-1.5 flex items-baseline justify-between gap-2">
      <p className="text-sm font-extrabold">{children}</p>
      {hint && <p className="text-xs font-medium text-ink-3">{hint}</p>}
    </div>
  );
}

/**
 * Day strip + month calendar + arrival-window grid (America/Detroit). Shared by the booking wizard
 * and the reschedule sheets, so a clean can only ever be moved to a slot it could have been booked in.
 * `days` is every bookable day; the strip shows the first two weeks and the calendar reaches the rest.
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
  const isOpen = (d: Date) => TIME_WINDOWS.some((w) => windowAvailable(d, w, earliest));
  const strip = days.slice(0, STRIP_DAYS);
  // A day picked in the calendar beyond the strip still shows, selected, at the strip's end.
  const picked = day && !strip.some((d) => dayKey(d) === dayKey(day)) ? days.find((d) => dayKey(d) === dayKey(day)) : undefined;
  const [calendarOpen, setCalendarOpen] = useState(false);
  const pickFromCalendar = (d: Date) => {
    onDay(d);
    setCalendarOpen(false);
  };
  return (
    <div className="space-y-6">
      <div>
        <Label
          hint={
            days.length > STRIP_DAYS && (
              <button
                type="button"
                onClick={() => setCalendarOpen((o) => !o)}
                aria-expanded={calendarOpen}
                disabled={disabled}
                className="inline-flex min-h-8 items-center gap-1 rounded-full px-2 text-xs font-extrabold text-brand disabled:opacity-40"
              >
                <CalendarDays className="h-4 w-4" /> {calendarOpen ? "Hide calendar" : "More dates"}
              </button>
            )
          }
        >
          Pick a day
        </Label>
        {calendarOpen ? (
          <MonthCalendar days={days} day={day} isOpen={isOpen} onPick={pickFromCalendar} disabled={disabled} />
        ) : (
          <div className={clsx("flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]", bleed)}>
            {[...strip, ...(picked ? [picked] : [])].map((d) => {
              const k = dayKey(d);
              const on = !!day && dayKey(day) === k;
              return (
                <button
                  key={k}
                  type="button"
                  disabled={disabled || !isOpen(d)}
                  onClick={() => onDay(d)}
                  aria-pressed={on}
                  className={clsx(
                    "flex w-[62px] shrink-0 flex-col items-center rounded-2xl border-2 py-2.5 transition active:scale-95 disabled:opacity-40",
                    on ? "border-brand bg-brand text-white" : "border-line bg-white text-ink",
                  )}
                >
                  <span className={clsx("text-[11px] font-semibold uppercase", on ? "text-white/80" : "text-ink-3")}>
                    {k === today ? "Today" : d.toLocaleDateString("en-US", { weekday: "short", timeZone: "America/Detroit" })}
                  </span>
                  <span className="text-xl font-extrabold leading-tight">{dayNumber(d)}</span>
                  <span className={clsx("text-[11px] font-medium", on ? "text-white/80" : "text-ink-3")}>
                    {d.toLocaleDateString("en-US", { month: "short", timeZone: "America/Detroit" })}
                  </span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div>
        <Label hint="Eastern time">Arrival window</Label>
        <div className="grid grid-cols-2 gap-2">
          {TIME_WINDOWS.map((w) => {
            const ok = day ? windowAvailable(day, w, earliest) : false;
            const passed = day ? !windowAvailable(day, w, now) : true;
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
                  <span className="block text-xs text-ink-3">{ok ? w.range : passed ? "Passed" : "Too soon"}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const WEEKDAY_HEADS = ["S", "M", "T", "W", "T", "F", "S"];
const dayNumber = (d: Date) => Number(d.toLocaleDateString("en-US", { day: "numeric", timeZone: "America/Detroit" }));

/** Month grid over the bookable days, one month at a time, Sunday first. */
function MonthCalendar({
  days,
  day,
  isOpen,
  onPick,
  disabled,
}: {
  days: Date[];
  day: Date | null;
  isOpen: (d: Date) => boolean;
  onPick: (d: Date) => void;
  disabled?: boolean;
}) {
  const bookable = useMemo(() => new Map(days.map((d) => [dayKey(d), d])), [days]);
  const first = days[0] ? monthOf(days[0]) : monthOf(new Date());
  const last = days.length ? monthOf(days[days.length - 1]) : first;
  const [shown, setShown] = useState(() => (day ? monthOf(day) : first));
  const index = (m: { year: number; month: number }) => m.year * 12 + m.month;
  const step = (by: number) => {
    const i = index(shown) + by;
    setShown({ year: Math.floor(i / 12), month: i % 12 });
  };
  const weeks = monthGrid(shown.year, shown.month);
  const title = new Date(Date.UTC(shown.year, shown.month, 15)).toLocaleDateString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
  const today = dayKey(new Date());
  return (
    <div className="rounded-2xl border-2 border-line bg-white p-3">
      <div className="mb-2 flex items-center justify-between">
        <button
          type="button"
          onClick={() => step(-1)}
          disabled={disabled || index(shown) <= index(first)}
          aria-label="Previous month"
          className="flex h-9 w-9 items-center justify-center rounded-full disabled:opacity-30"
        >
          <ChevronLeft className="h-5 w-5" />
        </button>
        <p className="text-sm font-extrabold" aria-live="polite">
          {title}
        </p>
        <button
          type="button"
          onClick={() => step(1)}
          disabled={disabled || index(shown) >= index(last)}
          aria-label="Next month"
          className="flex h-9 w-9 items-center justify-center rounded-full disabled:opacity-30"
        >
          <ChevronRight className="h-5 w-5" />
        </button>
      </div>
      <div className="grid grid-cols-7 gap-1 text-center" role="grid" aria-label={title}>
        {WEEKDAY_HEADS.map((h, i) => (
          <span key={i} className="pb-1 text-[11px] font-bold text-ink-3" aria-hidden>
            {h}
          </span>
        ))}
        {weeks.flat().map((cell, i) => {
          if (!cell) return <span key={i} />;
          const k = dayKey(cell);
          const target = bookable.get(k);
          const ok = !!target && isOpen(target);
          const on = !!day && dayKey(day) === k;
          return (
            <button
              key={k}
              type="button"
              disabled={disabled || !ok}
              onClick={() => target && onPick(target)}
              aria-pressed={on}
              aria-label={cell.toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", timeZone: "America/Detroit" })}
              className={clsx(
                "flex h-10 items-center justify-center rounded-xl text-sm font-bold tabular-nums transition active:scale-95 disabled:opacity-30",
                on ? "bg-brand text-white" : ok ? "bg-brand-soft/40 text-ink" : "text-ink-3",
                k === today && !on && "ring-2 ring-inset ring-brand/40",
              )}
            >
              {dayNumber(cell)}
            </button>
          );
        })}
      </div>
      <p className="mt-2 text-center text-[11px] text-ink-3">Book up to {Math.round(days.length / 30)} months ahead</p>
    </div>
  );
}
