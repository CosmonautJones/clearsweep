"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import clsx from "clsx";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
import {
  addMonths,
  dayOpen,
  initialFocus,
  isGridKey,
  longDate,
  monthBounds,
  monthIndex,
  monthOf,
  monthTitle,
  monthWeeks,
  moveFocus,
  nearestOpenDay,
  partsOf,
  serviceDay,
  serviceDayOf,
  type BookingRange,
  type MonthRef,
} from "@/lib/monthGrid";
import { dayKey } from "@/lib/schedule";

const WEEKDAYS = [
  ["Sunday", "Sun"],
  ["Monday", "Mon"],
  ["Tuesday", "Tue"],
  ["Wednesday", "Wed"],
  ["Thursday", "Thu"],
  ["Friday", "Fri"],
  ["Saturday", "Sat"],
] as const;

/**
 * Month calendar in a bottom sheet (America/Detroit). Days with no bookable arrival window are shown
 * but can't be focused or chosen; paging stops at the current month and at the booking horizon.
 * Choosing a day closes the sheet: the arrival window is picked back on the screen underneath.
 */
export function CalendarSheet({
  open,
  onClose,
  selected,
  onSelect,
  range,
  maxDays,
}: {
  open: boolean;
  onClose: () => void;
  selected: Date | null;
  onSelect: (day: Date) => void;
  range: BookingRange;
  /** Shown in the footnote ("up to 90 days ahead"). */
  maxDays: number;
}) {
  const headingId = useId();
  const gridRef = useRef<HTMLDivElement>(null);
  const bounds = useMemo(() => monthBounds(range), [range]);
  const [month, setMonth] = useState<MonthRef>(() => monthOf(selected ?? range.earliest));
  const [focus, setFocus] = useState<Date | null>(null);
  const moveDomFocus = useRef(false);

  // Each time it opens: show the chosen day's month (or the first bookable one) with that day ready for the keyboard.
  useEffect(() => {
    if (!open) return;
    const start = initialFocus(selected, range);
    setFocus(start);
    setMonth(start ? monthOf(start) : bounds.first);
    moveDomFocus.current = true;
    // Only when the sheet opens: `range` is rebuilt on every render of the parent.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const focusKey = focus ? dayKey(focus) : null;
  useEffect(() => {
    if (!open || !moveDomFocus.current || !focusKey) return;
    const cell = gridRef.current?.querySelector<HTMLElement>(`[data-day="${focusKey}"]`);
    if (cell) {
      moveDomFocus.current = false;
      cell.focus();
    }
  }, [open, focusKey, month]);

  const weeks = useMemo(() => monthWeeks(month), [month]);
  const todayKey = dayKey(new Date());
  const selectedKey = selected ? dayKey(selected) : null;
  const canPrev = monthIndex(month) > monthIndex(bounds.first);
  const canNext = monthIndex(month) < monthIndex(bounds.last);

  /** Show another month; the roving tab stop moves to an open day in it (when it has one). */
  const page = (step: 1 | -1) => {
    const target = addMonths(month, step);
    if (monthIndex(target) < monthIndex(bounds.first) || monthIndex(target) > monthIndex(bounds.last)) return;
    setMonth(target);
    const first = serviceDay(target.year, target.month, 1);
    const last = serviceDay(target.year, target.month + 1, 0);
    const wanted = focus ? serviceDay(target.year, target.month, Math.min(partsOf(focus).day, partsOf(last).day)) : first;
    const inMonth = (d: Date | null) => (d && monthIndex(monthOf(d)) === monthIndex(target) ? d : null);
    const next = (dayOpen(wanted, range) ? wanted : null) ?? inMonth(nearestOpenDay(first, 1, range)) ?? inMonth(nearestOpenDay(last, -1, range));
    if (next) setFocus(next);
    // The button just used is about to be disabled (first or last month): keep the keyboard inside the calendar.
    if (next && (monthIndex(target) === monthIndex(bounds.first) || monthIndex(target) === monthIndex(bounds.last))) moveDomFocus.current = true;
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (!focus || !isGridKey(e.key) || e.altKey || e.ctrlKey || e.metaKey) return;
    e.preventDefault();
    const next = moveFocus(focus, e.key, range);
    if (next.getTime() === focus.getTime()) return;
    moveDomFocus.current = true;
    setFocus(next);
    setMonth(monthOf(next));
  };

  const nothingOpen = open && !initialFocus(null, range);

  return (
    <Sheet open={open} onClose={onClose} title="Pick a date">
      <div className="mx-auto w-full max-w-[22rem] pb-1">
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            onClick={() => page(-1)}
            disabled={!canPrev}
            aria-label="Previous month"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line bg-white text-ink transition hover:bg-surface-2 disabled:opacity-30"
          >
            <ChevronLeft className="h-5 w-5" />
          </button>
          <h3 id={headingId} aria-live="polite" className="min-w-0 truncate text-base font-extrabold">
            {monthTitle(month)}
          </h3>
          <button
            type="button"
            onClick={() => page(1)}
            disabled={!canNext}
            aria-label="Next month"
            className="grid h-11 w-11 shrink-0 place-items-center rounded-full border border-line bg-white text-ink transition hover:bg-surface-2 disabled:opacity-30"
          >
            <ChevronRight className="h-5 w-5" />
          </button>
        </div>

        <div ref={gridRef} role="grid" aria-labelledby={headingId} onKeyDown={onKeyDown} className="mt-3 select-none">
          <div role="row" className="grid grid-cols-7">
            {WEEKDAYS.map(([long, short]) => (
              <span key={long} role="columnheader" aria-label={long} className="pb-1.5 text-center text-[11px] font-bold uppercase tracking-wide text-ink-3">
                <span aria-hidden>{short}</span>
              </span>
            ))}
          </div>
          {weeks.map((week, w) => (
            <div key={w} role="row" className="grid grid-cols-7">
              {week.map((d, i) => {
                if (!d) return <span key={i} role="gridcell" aria-hidden className="aspect-square" />;
                const k = dayKey(d);
                const ok = dayOpen(d, range);
                const isToday = k === todayKey;
                const on = k === selectedKey && ok;
                const label = `${longDate(d)}${isToday ? ", today" : ""}`;
                return (
                  <div key={k} role="gridcell" aria-selected={on} aria-disabled={ok ? undefined : true} className="aspect-square">
                    {ok ? (
                      // The whole cell is the tap target; the circle inside is what is drawn.
                      <button
                        type="button"
                        data-day={k}
                        tabIndex={k === focusKey ? 0 : -1}
                        aria-label={label}
                        aria-current={isToday ? "date" : undefined}
                        onClick={() => {
                          onSelect(serviceDayOf(d));
                          onClose();
                        }}
                        onFocus={() => setFocus(d)}
                        className="group flex h-full w-full items-center justify-center outline-none"
                      >
                        <span
                          className={clsx(
                            "relative flex h-[calc(100%-4px)] w-[calc(100%-4px)] items-center justify-center rounded-full text-[15px] font-bold tabular-nums transition",
                            "group-focus-visible:ring-2 group-focus-visible:ring-brand group-focus-visible:ring-offset-1 group-active:scale-95",
                            on ? "bg-brand text-white" : "text-ink group-hover:bg-surface-2",
                            isToday && !on && "ring-1 ring-inset ring-ink/40",
                          )}
                        >
                          {partsOf(d).day}
                          {isToday && <span aria-hidden className={clsx("absolute bottom-1 h-1 w-1 rounded-full", on ? "bg-white" : "bg-brand")} />}
                        </span>
                      </button>
                    ) : (
                      <span aria-label={`${label}, not available`} className="flex h-full w-full items-center justify-center">
                        <span
                          className={clsx(
                            "relative flex h-[calc(100%-4px)] w-[calc(100%-4px)] items-center justify-center rounded-full text-[15px] font-medium tabular-nums text-ink-3/50",
                            isToday && "ring-1 ring-inset ring-line",
                          )}
                        >
                          {partsOf(d).day}
                          {isToday && <span aria-hidden className="absolute bottom-1 h-1 w-1 rounded-full bg-brand/50" />}
                        </span>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {nothingOpen ? (
          <p role="status" className="mt-3 rounded-xl bg-surface-2 px-3 py-2.5 text-center text-sm text-ink-2">
            No dates are open right now.
          </p>
        ) : (
          <p className="mt-3 flex flex-wrap items-center justify-center gap-x-3 gap-y-1 text-center text-xs text-ink-3">
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-brand" /> Today
            </span>
            <span>Book up to {maxDays} days ahead</span>
            <span>Eastern time</span>
          </p>
        )}
      </div>
    </Sheet>
  );
}
