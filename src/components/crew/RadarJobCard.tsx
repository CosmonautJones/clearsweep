"use client";

import clsx from "clsx";
import { AlertTriangle, CalendarClock, Camera, ChevronRight, Clock, Home, Lock, MapPin, ShieldCheck, Sparkles, Zap } from "lucide-react";
import { Button } from "@/components/ui";
import { StageBadge } from "@/components/ui/Stage";
import { CONDITION_LABEL, TIER_LABEL, money, windowLabel } from "@/lib/format";
import type { Job, JobRoom } from "@/lib/types";
import { areaOf, bedBath, firstName, hoursLabel, payoutOf, sqftLabel, travelShareOf } from "./crewData";
import { PhotoImg } from "@/components/ui/PhotoImg";

export interface RadarJob extends Job {
  rooms: JobRoom[];
  customerName: string;
  /** Miles from the crew's base (not the hub). */
  distance: number | null;
}

export const fmtMiles = (d: number | null) => (d == null ? "— mi" : `${d < 10 ? d.toFixed(1) : Math.round(d)} mi`);

/** Small badges shared by the offer card and the details sheet. */
export function OfferBadges({ job, className }: { job: Job; className?: string }) {
  return (
    <div className={clsx("flex flex-wrap items-center gap-1.5", className)}>
      {job.rush && (
        <span className="inline-flex items-center gap-1 rounded-md bg-orange-100 px-2 py-0.5 text-[11px] font-extrabold text-orange-800">
          <Zap className="h-3 w-3" /> Rush +25%
        </span>
      )}
      {job.booking_type === "baseline_deep" && (
        <span className="inline-flex items-center gap-1 rounded-md bg-violet-100 px-2 py-0.5 text-[11px] font-extrabold text-violet-800">
          <Sparkles className="h-3 w-3" /> New client · Baseline
        </span>
      )}
      <span className="rounded-md bg-brand-soft px-2 py-0.5 text-[11px] font-bold text-brand-dark">{TIER_LABEL[job.service_tier]}</span>
      {job.condition && (
        <span
          className={clsx(
            "rounded-md px-2 py-0.5 text-[11px] font-bold",
            job.condition === "heavy" ? "bg-red-50 text-red-700" : job.condition === "moderate" ? "bg-amber-50 text-amber-800" : "bg-surface-2 text-ink-2",
          )}
        >
          {CONDITION_LABEL[job.condition]} condition
        </span>
      )}
    </div>
  );
}

/** "Customer deposit secured" — the Dasher "Guaranteed pay" equivalent. */
export function DepositBadge({ job, className }: { job: Pick<Job, "deposit_amount">; className?: string }) {
  if (!(job.deposit_amount > 0)) return null;
  return (
    <span
      className={clsx(
        "inline-flex items-center gap-1 rounded-md bg-emerald-50 px-2 py-0.5 text-[10px] font-extrabold uppercase tracking-wide text-emerald-700",
        className,
      )}
    >
      <ShieldCheck className="h-3 w-3" /> Deposit secured
    </span>
  );
}

/** Open-job offer card in the radar's bottom-sheet stack: big payout, scope facts and the customer's room photos. */
export function RadarJobCard({
  job,
  selected,
  accepting,
  fullWidth,
  conflict,
  onSelect,
  onDetails,
  onAccept,
  cardRef,
}: {
  job: RadarJob;
  selected: boolean;
  accepting: boolean;
  fullWidth?: boolean;
  conflict?: boolean;
  onSelect: () => void;
  onDetails: () => void;
  onAccept: () => void;
  cardRef?: (el: HTMLDivElement | null) => void;
}) {
  const photos = job.rooms.filter((r) => r.customer_photo_url);
  const travel = travelShareOf(job);
  const facts = [sqftLabel(job.sqft), bedBath(job)].filter(Boolean).join(" · ");
  const estHours = job.labor_hours != null ? job.labor_hours : job.estimated_duration_mins ? Math.round((job.estimated_duration_mins / 60) * 2) / 2 : null;
  return (
    <div
      ref={cardRef}
      data-job-id={job.id}
      role="group"
      aria-label={`Offer: ${firstName(job.customerName) || "Customer"} · ${areaOf(job.address)} · ${money(payoutOf(job))}`}
      onClick={onSelect}
      className={clsx(
        fullWidth ? "w-full" : "w-[calc(100%-2.5rem)] shrink-0 snap-center",
        "cursor-pointer rounded-3xl border bg-card p-4 shadow-card transition",
        selected ? "border-brand/60 ring-2 ring-brand/70" : "border-line/70",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <span className="min-w-0 text-[34px] font-black leading-none tracking-tight text-brand tabular-nums max-[379px]:text-[28px]">
          {money(payoutOf(job))}
        </span>
        <div className="shrink-0 text-right">
          <div className="flex items-center justify-end gap-1 whitespace-nowrap text-sm font-extrabold text-ink">
            <MapPin className="h-3.5 w-3.5 text-brand" /> {fmtMiles(job.distance)}
          </div>
          {estHours != null && (
            <div className="mt-0.5 flex items-center justify-end gap-1 whitespace-nowrap text-[11px] font-semibold text-ink-3">
              <Clock className="h-3 w-3" /> {hoursLabel(estHours)}
            </div>
          )}
        </div>
      </div>
      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-semibold text-ink-3">
          Your payout{travel > 0 ? <span className="text-ink-2"> · incl. {money(travel)} travel</span> : null}
        </span>
        <DepositBadge job={job} />
      </div>

      <OfferBadges job={job} className="mt-2.5" />

      {conflict && (
        <div className="mt-2 flex items-center gap-1.5 rounded-xl bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-900">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600" /> Overlaps a clean already on your schedule
        </div>
      )}

      <div className="mt-2.5 space-y-1 text-[13px] font-semibold text-ink-2">
        <div className="flex items-center gap-1.5">
          <Home className="h-3.5 w-3.5 shrink-0 text-ink-3" />
          {[facts, `${job.rooms.length} room${job.rooms.length === 1 ? "" : "s"}`].filter(Boolean).join(" · ")}
        </div>
        <div className="flex items-center gap-1.5">
          <CalendarClock className="h-3.5 w-3.5 shrink-0 text-ink-3" />
          <span className="truncate">{windowLabel(job.scheduled_window, job.scheduled_end)}</span>
        </div>
        <div className="truncate text-xs font-medium text-ink-3">
          <span className="font-bold text-ink">{firstName(job.customerName)}</span> · {areaOf(job.address)}
        </div>
      </div>

      <div className="mt-3">
        <div className="mb-1.5 flex items-center justify-between text-[10px] font-extrabold uppercase tracking-wider text-ink-3">
          <span>Customer room photos</span>
          {photos.length > 0 && <span className="text-emerald-600">Scope verified</span>}
        </div>
        {photos.length > 0 ? (
          <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none]" onClick={(e) => e.stopPropagation()}>
            {photos.map((r) => (
              <button key={r.id} type="button" onClick={onDetails} className="w-24 shrink-0 text-left">
                <div className="relative aspect-[4/3] overflow-hidden rounded-lg bg-surface-2">
                  <PhotoImg src={r.customer_photo_url!} alt={r.room_name} loading="lazy" className="h-full w-full object-cover" />
                  <StageBadge stage="customer" className="absolute bottom-1 left-1 px-1 py-0 text-[8px]" />
                </div>
                <div className="mt-1 truncate text-[11px] font-semibold text-ink-2">{r.room_name}</div>
              </button>
            ))}
          </div>
        ) : job.address_redacted ? (
          <div className="flex items-center gap-1.5 text-xs text-ink-3">
            <Lock className="h-3.5 w-3.5 shrink-0" /> Exact address &amp; room photos unlock after you accept
          </div>
        ) : (
          <div className="flex items-center gap-1.5 text-xs text-ink-3">
            <Camera className="h-3.5 w-3.5" /> No room photos uploaded
          </div>
        )}
      </div>

      <div className="mt-3 flex gap-2" onClick={(e) => e.stopPropagation()}>
        <Button variant="secondary" className="shrink-0 px-4 max-[389px]:px-3.5" onClick={onDetails}>
          Details <ChevronRight className="h-4 w-4" />
        </Button>
        <Button
          className="min-w-0 flex-1 whitespace-nowrap shadow-lg shadow-brand/25"
          loading={accepting}
          onClick={onAccept}
          aria-label={`Accept · ${money(payoutOf(job))}`}
        >
          {/* The payout is already the card's headline; drop it from the button when space is tight. */}
          Accept<span className="max-[389px]:hidden"> · {money(payoutOf(job))}</span>
        </Button>
      </div>
    </div>
  );
}
