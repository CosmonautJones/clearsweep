"use client";

import clsx from "clsx";
import { Clock, HandCoins, MapPin, Receipt, ShieldCheck, Zap } from "lucide-react";
import { Card, ErrorNote, Spinner } from "@/components/ui";
import { BOOKING_LABEL, TIER_LABEL, money, pct } from "@/lib/format";
import type { BookingType, Quote } from "@/lib/types";
import { WindowPicker } from "@/components/schedule/WindowPicker";
import type { WindowKey } from "@/lib/schedule";
import { lateFee } from "@/lib/fees";
import { homeSummary, type HomeSize } from "./homeSummary";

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
  home,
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
  home?: HomeSize;
}) {
  return (
    <div className="space-y-6">
      <WindowPicker days={days} day={day} onDay={onDay} win={win} onWin={onWin} />

      <QuoteCard quote={quote} loading={loading} error={error} bookingType={bookingType} roomCount={roomCount} home={home} />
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
  home,
}: {
  quote: Quote | null;
  loading: boolean;
  error: string | null;
  bookingType: BookingType;
  roomCount: number;
  home?: HomeSize;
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
        {home && <p className="mb-3 -mt-2 text-xs font-semibold text-ink-2">Your home: {homeSummary(home)}</p>}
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
    <div className="rounded-2xl border-2 border-ink/10 bg-card p-4">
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
              <span className="font-bold">Balance {money(quote.balance)}</span> is charged when you approve the walk-through or when its review window expires without a touch-up request
            </span>
          </li>
          <li className="flex items-start gap-2">
            <Step n={3} />
            <span>
              <span className="font-bold">Free cancellation</span> until {quote.cancel_free_hours} h before{" "}
              {lateFee(quote) > 0
                ? `(after that, cancelling costs your deposit or ${money(lateFee(quote))}, whichever is more)`
                : "(then the deposit is kept)"}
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
