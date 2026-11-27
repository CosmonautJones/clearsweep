"use client";

import clsx from "clsx";
import { Clock, HandCoins, MapPin, Receipt, ShieldCheck, Zap } from "lucide-react";
import { Card, ErrorNote, Spinner } from "@/components/ui";
import { BOOKING_LABEL, TIER_LABEL, money, pct } from "@/lib/format";
import type { BookingType, Quote } from "@/lib/types";
import { FieldLabel } from "./Controls";

export const TIME_WINDOWS = [
  { key: "morning", label: "Morning", range: "8–11 AM", start: 8, end: 11 },
  { key: "midday", label: "Midday", range: "11 AM–2 PM", start: 11, end: 14 },
  { key: "afternoon", label: "Afternoon", range: "2–5 PM", start: 14, end: 17 },
  { key: "evening", label: "Evening", range: "5–8 PM", start: 17, end: 20 },
] as const;
export type WindowKey = (typeof TIME_WINDOWS)[number]["key"];
type Win = (typeof TIME_WINDOWS)[number];

/** Local-midnight Date for each of the next `n` days (today first). */
export function nextDays(n = 14, now = new Date()): Date[] {
  return Array.from({ length: n }, (_, i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + i));
}

export const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;

/** A window is bookable if it hasn't started yet. */
export function windowAvailable(day: Date, w: Win, now = new Date()) {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), w.start).getTime() > now.getTime();
}

export function firstOpenWindow(day: Date): WindowKey | null {
  return TIME_WINDOWS.find((w) => windowAvailable(day, w))?.key ?? null;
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
  loading,
  error,
  bookingType,
  roomCount,
}: {
  days: Date[];
  day: Date | null;
  onDay: (d: Date) => void;
  win: WindowKey | null;
  onWin: (w: WindowKey) => void;
  quote: Quote | null;
  loading: boolean;
  error: string | null;
  bookingType: BookingType;
  roomCount: number;
}) {
  const today = dayKey(new Date());
  return (
    <div className="space-y-6">
      <div>
        <FieldLabel>Pick a day</FieldLabel>
        <div className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
          {days.map((d) => {
            const k = dayKey(d);
            const on = !!day && dayKey(day) === k;
            const anyOpen = TIME_WINDOWS.some((w) => windowAvailable(d, w));
            return (
              <button
                key={k}
                type="button"
                disabled={!anyOpen}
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
        </div>
      </div>

      <div>
        <FieldLabel>Arrival window</FieldLabel>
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
                aria-pressed={on}
                className={clsx(
                  "flex items-center gap-2 rounded-2xl border-2 px-3 py-3 text-left transition active:scale-[0.98] disabled:opacity-40",
                  on ? "border-brand bg-brand-soft" : "border-line bg-white",
                )}
              >
                <Clock className={clsx("h-4 w-4 shrink-0", on ? "text-brand" : "text-ink-3")} />
                <span>
                  <span className="block font-extrabold">{w.label}</span>
                  <span className="block text-xs text-ink-3">{ok ? w.range : "Passed"}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      <QuoteCard quote={quote} loading={loading} error={error} bookingType={bookingType} roomCount={roomCount} />
    </div>
  );
}

/** Itemized server quote + travel split + payment/cancellation policy. */
export function QuoteCard({
  quote,
  loading,
  error,
  bookingType,
  roomCount,
}: {
  quote: Quote | null;
  loading: boolean;
  error: string | null;
  bookingType: BookingType;
  roomCount: number;
}) {
  if (!quote)
    return (
      <Card className="flex min-h-40 flex-col items-center justify-center gap-2 p-4 text-sm text-ink-3">
        {error ? <ErrorNote>{error}</ErrorNote> : <Spinner />}
        {!error && "Pricing your clean…"}
      </Card>
    );

  const staleError = error ? <ErrorNote>{`Couldn't update the price: ${error}`}</ErrorNote> : null;
  const freeRadius = quote.free_radius_miles;
  return (
    <div className="space-y-3">
      {staleError}
      <Card className={clsx("p-4 transition-opacity", (loading || error) && "opacity-60")}>
        <div className="mb-1 flex items-center gap-2">
          <Receipt className="h-5 w-5 text-brand" />
          <p className="font-extrabold">Transparent estimate</p>
          {loading && <Spinner className="ml-auto h-4 w-4" />}
          {quote.rush && !loading && (
            <span className="ml-auto inline-flex items-center gap-1 rounded-full bg-orange-100 px-2 py-0.5 text-[11px] font-extrabold text-orange-800">
              <Zap className="h-3 w-3" /> Rush
            </span>
          )}
        </div>
        <p className="mb-3 text-xs text-ink-3">
          {BOOKING_LABEL[bookingType]} · {TIER_LABEL[quote.tier]} · {roomCount} room{roomCount === 1 ? "" : "s"}
        </p>
        <ul className="space-y-2 text-sm">
          {quote.lines.map((l, i) => (
            <li key={`${l.label}-${i}`} className={clsx("flex justify-between gap-3", l.muted ? "text-ink-3" : "text-ink-2")}>
              <span>{l.label}</span>
              <span className={clsx("shrink-0 whitespace-nowrap tabular-nums", !l.muted && "font-semibold", l.amount < 0 && "text-emerald-700")}>
                {l.amount < 0 ? `−${money(-l.amount)}` : money(l.amount)}
              </span>
            </li>
          ))}
        </ul>
        <div className="mt-3 flex items-baseline justify-between border-t border-line pt-3">
          <span className="font-extrabold">Total</span>
          <span className="text-2xl font-extrabold tabular-nums">{money(quote.total)}</span>
        </div>
        <div className="mt-3 grid gap-1.5 text-sm text-ink-2">
          <p className="flex items-center gap-2">
            <Clock className="h-4 w-4 shrink-0 text-ink-3" /> About {quote.labor_hours} labor hour
            {quote.labor_hours === 1 ? "" : "s"}
          </p>
          {quote.distance_miles != null && quote.hub_name && (
            <p className="flex items-center gap-2">
              <MapPin className="h-4 w-4 shrink-0 text-ink-3" />
              {quote.distance_miles} mi from {quote.hub_name} hub
              {quote.travel_fee <= 0 && freeRadius != null && (
                <span className="text-ink-3"> · within {freeRadius} mi free</span>
              )}
            </p>
          )}
          {quote.travel_fee > 0 && (
            <p className="flex items-center gap-2">
              <HandCoins className="h-4 w-4 shrink-0 text-ink-3" />
              {money(quote.travel_fee_cleaner)} of the travel fee goes to your cleaner
            </p>
          )}
          {quote.rush && (
            <p className="flex items-center gap-2 text-orange-800">
              <Zap className="h-4 w-4 shrink-0" /> Starts within {quote.rush_hours} h, so a rush fee applies
            </p>
          )}
        </div>
      </Card>

      <PolicyBox quote={quote} />
    </div>
  );
}

export function PolicyBox({ quote }: { quote: Quote }) {
  const free = quote.total <= 0;
  return (
    <div className="rounded-2xl border-2 border-ink/10 bg-white p-4">
      <p className="mb-2 flex items-center gap-1.5 text-sm font-extrabold">
        <ShieldCheck className="h-4 w-4 text-brand" /> How you pay
      </p>
      {free ? (
        <p className="text-sm text-ink-2">Nothing due: your credit covers this clean.</p>
      ) : (
        <ol className="space-y-2 text-sm">
          <li className="flex items-start gap-2">
            <Step n={1} />
            <span>
              <span className="font-bold">Today: {pct(quote.deposit_pct)} deposit {money(quote.deposit)}</span>
            </span>
          </li>
          <li className="flex items-start gap-2">
            <Step n={2} />
            <span>
              <span className="font-bold">Balance {money(quote.balance)}</span> is charged after you approve the
              walk-through
            </span>
          </li>
          <li className="flex items-start gap-2">
            <Step n={3} />
            <span>
              <span className="font-bold">Free cancellation</span> until {quote.cancel_free_hours} h before (then the
              deposit is kept)
            </span>
          </li>
        </ol>
      )}
    </div>
  );
}

function Step({ n }: { n: number }) {
  return (
    <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-brand-soft text-[11px] font-extrabold text-brand-dark">
      {n}
    </span>
  );
}
