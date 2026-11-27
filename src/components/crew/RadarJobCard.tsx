"use client";

import clsx from "clsx";
import { Clock, MapPin, DoorOpen, CalendarClock, ChevronRight, Camera } from "lucide-react";
import { Button, Card, Pill } from "@/components/ui";
import { BOOKING_LABEL, TIER_LABEL, duration, money, windowLabel } from "@/lib/format";
import type { Job, JobRoom } from "@/lib/types";
import { areaOf, firstName, payoutOf } from "./crewData";

export interface RadarJob extends Job {
  rooms: JobRoom[];
  customerName: string;
  distance: number | null;
}

export const fmtMiles = (d: number | null) => (d == null ? "— mi" : `${d < 10 ? d.toFixed(1) : Math.round(d)} mi`);

/** Open-job card in the radar feed: big payout, key stats and the customer's room photos (pre-accept transparency). */
export function RadarJobCard({
  job,
  selected,
  accepting,
  onSelect,
  onDetails,
  onAccept,
  cardRef,
}: {
  job: RadarJob;
  selected: boolean;
  accepting: boolean;
  onSelect: () => void;
  onDetails: () => void;
  onAccept: () => void;
  cardRef?: (el: HTMLDivElement | null) => void;
}) {
  const photos = job.rooms.filter((r) => r.customer_photo_url);
  return (
    <div ref={cardRef} className="scroll-mt-28">
      <Card
        onClick={onSelect}
        className={clsx(
          "cursor-pointer overflow-hidden p-4 transition",
          selected ? "ring-2 ring-brand border-transparent" : "hover:border-line",
        )}
      >
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[28px] font-black leading-none tracking-tight text-brand">{money(payoutOf(job))}</div>
            <div className="mt-1 text-xs font-medium text-ink-3">Est. payout · job {money(job.estimated_price)}</div>
          </div>
          <span className="flex items-center gap-1 rounded-full bg-ink px-2.5 py-1 text-xs font-bold text-white">
            <MapPin className="h-3.5 w-3.5" /> {fmtMiles(job.distance)}
          </span>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm font-semibold text-ink-2">
          <span className="flex items-center gap-1">
            <Clock className="h-4 w-4 text-ink-3" /> {duration(job.estimated_duration_mins)}
          </span>
          <span className="flex items-center gap-1">
            <DoorOpen className="h-4 w-4 text-ink-3" /> {job.rooms.length} room{job.rooms.length === 1 ? "" : "s"}
          </span>
          <span className="flex items-center gap-1">
            <CalendarClock className="h-4 w-4 text-ink-3" /> {windowLabel(job.scheduled_window, job.scheduled_end)}
          </span>
        </div>

        <div className="mt-2 flex flex-wrap gap-1.5">
          <Pill className="bg-brand-soft text-brand-dark">{TIER_LABEL[job.service_tier]}</Pill>
          <Pill>{BOOKING_LABEL[job.booking_type]}</Pill>
        </div>

        <div className="mt-2 text-sm text-ink-3">
          <span className="font-semibold text-ink">{firstName(job.customerName)}</span> · {areaOf(job.address)}
        </div>

        {photos.length > 0 ? (
          <div className="-mx-4 mt-3 flex gap-2 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
            {photos.map((r) => (
              <div key={r.id} className="w-24 shrink-0">
                <div className="relative aspect-[4/3] overflow-hidden rounded-lg bg-surface-2">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={r.customer_photo_url!} alt={r.room_name} loading="lazy" className="h-full w-full object-cover" />
                </div>
                <div className="mt-1 truncate text-[11px] font-semibold text-ink-2">{r.room_name}</div>
              </div>
            ))}
          </div>
        ) : (
          <div className="mt-3 flex items-center gap-1.5 text-xs text-ink-3">
            <Camera className="h-3.5 w-3.5" /> No room photos uploaded
          </div>
        )}

        <div className="mt-3 flex gap-2" onClick={(e) => e.stopPropagation()}>
          <Button variant="secondary" className="flex-1" onClick={onDetails}>
            View details <ChevronRight className="h-4 w-4" />
          </Button>
          <Button className="flex-1" loading={accepting} onClick={onAccept}>
            Accept
          </Button>
        </div>
      </Card>
    </div>
  );
}
