"use client";

import clsx from "clsx";
import { Clock, Eye, Receipt } from "lucide-react";
import { Card } from "@/components/ui";
import { BOOKING_LABEL, duration, money } from "@/lib/format";
import { CREW_PAYOUT_RATE } from "@/lib/pricing";
import type { BookingType } from "@/lib/types";
import type { Quote } from "./lines";

export const TIME_WINDOWS = [
  { key: "morning", label: "Morning", range: "8–11 AM", start: 8, end: 11 },
  { key: "midday", label: "Midday", range: "11 AM–2 PM", start: 11, end: 14 },
  { key: "afternoon", label: "Afternoon", range: "2–5 PM", start: 14, end: 17 },
  { key: "evening", label: "Evening", range: "5–8 PM", start: 17, end: 20 },
] as const;
export type WindowKey = (typeof TIME_WINDOWS)[number]["key"];

/** Local-midnight Date for each of the next 7 days (today first). */
export function nextSevenDays(now = new Date()): Date[] {
  return Array.from({ length: 7 }, (_, i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + i));
}

export function dayKey(d: Date) {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
}

/** A window is bookable if it hasn't started yet. */
export function windowAvailable(day: Date, w: (typeof TIME_WINDOWS)[number], now = new Date()) {
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), w.start);
  return start.getTime() > now.getTime();
}

export function windowISO(day: Date, key: WindowKey) {
  const w = TIME_WINDOWS.find((t) => t.key === key)!;
  const start = new Date(day.getFullYear(), day.getMonth(), day.getDate(), w.start);
  const end = new Date(day.getFullYear(), day.getMonth(), day.getDate(), w.end);
  return { start: start.toISOString(), end: end.toISOString() };
}

export function TimeEstimateStep({
  days,
  day,
  onDay,
  win,
  onWin,
  quote,
  bookingType,
  roomCount,
}: {
  days: Date[];
  day: Date | null;
  onDay: (d: Date) => void;
  win: WindowKey | null;
  onWin: (w: WindowKey) => void;
  quote: Quote;
  bookingType: BookingType;
  roomCount: number;
}) {
  const today = dayKey(new Date());
  return (
    <div className="space-y-5">
      <div>
        <p className="mb-2 text-sm font-bold">Pick a day</p>
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
          {days.map((d) => {
            const k = dayKey(d);
            const on = day && dayKey(day) === k;
            const anyOpen = TIME_WINDOWS.some((w) => windowAvailable(d, w));
            return (
              <button
                key={k}
                type="button"
                disabled={!anyOpen}
                onClick={() => onDay(d)}
                className={clsx(
                  "flex w-[62px] shrink-0 flex-col items-center rounded-2xl border-2 py-2.5 transition active:scale-95 disabled:opacity-40",
                  on ? "border-ink bg-ink text-white" : "border-line bg-white text-ink",
                )}
              >
                <span className={clsx("text-[11px] font-semibold uppercase", on ? "text-white/70" : "text-ink-3")}>
                  {k === today ? "Today" : d.toLocaleDateString("en-US", { weekday: "short" })}
                </span>
                <span className="text-xl font-extrabold leading-tight">{d.getDate()}</span>
                <span className={clsx("text-[11px] font-medium", on ? "text-white/70" : "text-ink-3")}>
                  {d.toLocaleDateString("en-US", { month: "short" })}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <div>
        <p className="mb-2 text-sm font-bold">Arrival window</p>
        <div className="grid grid-cols-2 gap-2">
          {TIME_WINDOWS.map((w) => {
            const ok = day ? windowAvailable(day, w) : false;
            const on = win === w.key && ok;
            return (
              <button
                key={w.key}
                type="button"
                disabled={!ok}
                onClick={() => onWin(w.key)}
                className={clsx(
                  "rounded-2xl border-2 px-3 py-3 text-left transition active:scale-[0.98] disabled:opacity-40",
                  on ? "border-ink bg-ink text-white" : "border-line bg-white",
                )}
              >
                <span className="block font-bold">{w.label}</span>
                <span className={clsx("block text-xs", on ? "text-white/70" : "text-ink-3")}>{w.range}</span>
              </button>
            );
          })}
        </div>
      </div>

      <Card className="p-4">
        <div className="mb-3 flex items-center gap-2">
          <Receipt className="h-5 w-5 text-brand" />
          <p className="font-extrabold">Transparent estimate</p>
        </div>
        <p className="mb-3 text-xs text-ink-3">
          {BOOKING_LABEL[bookingType]} · {roomCount} room{roomCount === 1 ? "" : "s"}
        </p>
        <ul className="space-y-2 text-sm">
          {quote.lines.map((l) => (
            <li key={l.label} className={clsx("flex justify-between gap-3", l.muted ? "text-brand-dark" : "text-ink-2")}>
              <span>{l.label}</span>
              <span className="shrink-0 font-semibold tabular-nums">
                {l.amount < 0 ? `−${money(-l.amount)}` : money(l.amount)}
              </span>
            </li>
          ))}
        </ul>
        <div className="mt-3 flex items-baseline justify-between border-t border-line pt-3">
          <span className="font-bold">Estimated total</span>
          <span className="text-2xl font-extrabold tabular-nums">{money(quote.price)}</span>
        </div>
        <p className="mt-2 flex items-center gap-1.5 text-sm text-ink-2">
          <Clock className="h-4 w-4 text-ink-3" /> About {duration(quote.mins)} on site
        </p>
        <p className="mt-3 flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2 text-xs text-ink-2">
          <Eye className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Transparency runs both ways: your crew sees their payout ({Math.round(CREW_PAYOUT_RATE * 100)}% of the job) and
          your room photos before they accept. If the job turns out bigger, they must ask you before the price changes.
        </p>
      </Card>
    </div>
  );
}
