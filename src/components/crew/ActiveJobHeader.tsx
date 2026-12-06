"use client";

import { CalendarClock, Clock, ExternalLink, Layers, MapPin, ShieldCheck, StickyNote } from "lucide-react";
import { Card, StatusBadge } from "@/components/ui";
import { BOOKING_LABEL, CONDITION_LABEL, FLOORING_LABEL, money, windowLabel } from "@/lib/format";
import type { Job } from "@/lib/types";
import { bedBath, cleanShareOf, mapsUrl, payoutOf, sqftLabel, travelShareOf } from "./crewData";
import { OfferBadges } from "./RadarJobCard";

/** Active-job header: customer, address + Directions, window, payout split, deposit badge, home facts, notes. */
export function ActiveJobHeader({ job, customerName, roomCount }: { job: Job; customerName: string; roomCount: number }) {
  const travel = travelShareOf(job);
  const facts = [sqftLabel(job.sqft), bedBath(job), job.condition && `${CONDITION_LABEL[job.condition]} condition`].filter(Boolean);
  return (
    <Card className="overflow-hidden p-0">
      <div className="bg-hero px-4 pb-4 pt-3.5 text-white">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <StatusBadge status={job.status} className="max-[379px]:px-2 max-[379px]:text-[11px]" />
            <h1 className="mt-2 truncate text-xl font-extrabold">{customerName}</h1>
            <div className="mt-0.5 text-xs text-white/60">
              {BOOKING_LABEL[job.booking_type]} · {roomCount} room{roomCount === 1 ? "" : "s"}
            </div>
          </div>
          <div className="shrink-0 text-right">
            <div className="text-[34px] font-black leading-none tracking-tight text-brand tabular-nums max-[379px]:text-[28px]">{money(payoutOf(job))}</div>
            <div className="mt-1 text-[11px] text-white/70">
              {money(cleanShareOf(job))} clean{travel > 0 ? ` + ${money(travel)} travel` : ""}
            </div>
          </div>
        </div>
        {job.deposit_amount > 0 && (
          <div className="mt-2.5 inline-flex items-center gap-1.5 rounded-lg bg-emerald-500/15 px-2.5 py-1 text-xs font-bold text-emerald-300">
            <ShieldCheck className="h-3.5 w-3.5" /> Customer deposit secured · {money(job.deposit_amount)}
          </div>
        )}
      </div>

      <div className="space-y-3 p-4">
        <a
          href={mapsUrl(job.address)}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={`Directions to ${job.address}`}
          className="flex items-center gap-2 rounded-xl bg-surface px-3 py-2.5 text-sm font-semibold active:bg-surface-2"
        >
          <MapPin className="h-4 w-4 shrink-0 text-brand" />
          <span className="min-w-0 flex-1 truncate">{job.address}</span>
          <span className="flex shrink-0 items-center gap-1 text-xs font-bold text-brand">
            Directions <ExternalLink className="h-3.5 w-3.5" />
          </span>
        </a>

        <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 text-sm">
          <div className="flex items-start gap-1.5 rounded-xl bg-surface px-3 py-2">
            <CalendarClock className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
            <WindowLines label={windowLabel(job.scheduled_window, job.scheduled_end)} />
          </div>
          <div className="flex items-start gap-1.5 rounded-xl bg-surface px-3 py-2">
            <Clock className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
            <span className="font-semibold">{job.labor_hours != null ? `${job.labor_hours} labor hrs` : "—"}</span>
          </div>
        </div>

        <OfferBadges job={job} />

        {(facts.length > 0 || job.flooring.length > 0) && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs text-ink-2">
            <Layers className="h-3.5 w-3.5 text-ink-3" />
            {facts.length > 0 && <span className="font-semibold">{facts.join(" · ")}</span>}
            {job.flooring.map((f) => (
              <span key={f} className="rounded-full bg-surface-2 px-2 py-0.5 font-semibold">
                {FLOORING_LABEL[f] ?? f}
              </span>
            ))}
          </div>
        )}

        {job.layout_notes && (
          <div className="flex gap-2 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
            <StickyNote className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              <span className="font-semibold">Access & layout: </span>
              {job.layout_notes}
            </p>
          </div>
        )}
      </div>
    </Card>
  );
}

/** "Fri, Nov 27 · 1:00 PM–4:00 PM" → date on one line, time range on the next (no mid-range wraps in narrow chips). */
function WindowLines({ label }: { label: string }) {
  const i = label.indexOf(" · ");
  if (i < 0) return <span className="font-semibold">{label}</span>;
  return (
    <span className="min-w-0 font-semibold leading-snug">
      <span className="block">{label.slice(0, i)}</span>
      {/* nbsp before AM/PM so a narrow chip breaks at the en dash ("1:00 PM–" / "4:00 PM"), never inside a time */}
      <span className="block text-xs text-ink-2">{label.slice(i + 3).replace(/ (AM|PM)/g, "\u00a0$1")}</span>
    </span>
  );
}
