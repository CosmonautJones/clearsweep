"use client";

import Link from "next/link";
import { CalendarDays, ChevronRight, Gift, ImageIcon, LayoutGrid } from "lucide-react";
import { Card, Pill, StatusBadge } from "@/components/ui";
import { BOOKING_LABEL, TIER_LABEL, money, windowLabel } from "@/lib/format";
import { jobThumb, roomProgress, type JobWithRooms } from "./data";

/** Compact job row for My Cleans. */
export function JobCard({ job }: { job: JobWithRooms }) {
  const thumb = jobThumb(job);
  const { done, total } = roomProgress(job.job_rooms);
  const free = job.credits_redeemed > 0;
  return (
    <Link href={`/customer/jobs/${job.id}`} className="block">
      <Card className="flex gap-3 p-3 transition active:scale-[0.99]">
        <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl bg-surface-2">
          {thumb ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={thumb} alt="" className="h-full w-full object-cover" loading="lazy" />
          ) : (
            <div className="flex h-full w-full items-center justify-center text-ink-3">
              <ImageIcon className="h-6 w-6" />
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <p className="truncate font-bold">{TIER_LABEL[job.service_tier]}</p>
            <p className="shrink-0 font-bold">{free ? "Free" : money(job.estimated_price)}</p>
          </div>
          <p className="truncate text-xs text-ink-3">{BOOKING_LABEL[job.booking_type]}</p>
          <p className="mt-1 flex items-center gap-1 truncate text-xs text-ink-2">
            <CalendarDays className="h-3.5 w-3.5 shrink-0" />
            {windowLabel(job.scheduled_window, job.scheduled_end)}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <StatusBadge status={job.status} />
            <Pill>
              <LayoutGrid className="h-3 w-3" />
              {job.status === "completed" || done === 0 ? `${total} room${total === 1 ? "" : "s"}` : `${done}/${total} rooms`}
            </Pill>
            {free && (
              <Pill className="bg-brand-soft text-brand-dark">
                <Gift className="h-3 w-3" /> Credits
              </Pill>
            )}
          </div>
        </div>
        <ChevronRight className="h-5 w-5 shrink-0 self-center text-ink-3" />
      </Card>
    </Link>
  );
}
