"use client";

import Link from "next/link";
import clsx from "clsx";
import { CalendarDays, ChevronRight, ImageIcon, LayoutGrid, Wallet } from "lucide-react";
import { Card, Pill, StatusBadge } from "@/components/ui";
import { BOOKING_LABEL, TIER_LABEL, money, windowLabel } from "@/lib/format";
import { jobThumb, roomProgress, type JobWithRooms } from "./data";

/** Compact job row for My Cleans. */
export function JobCard({ job }: { job: JobWithRooms }) {
  const thumb = jobThumb(job);
  const { done, total } = roomProgress(job.job_rooms);
  const review = job.status === "pending_review";
  const live = ["in_progress", "touch_up", "scope_adjustment_pending"].includes(job.status);
  return (
    <Link href={`/customer/jobs/${job.id}`} className="block">
      <Card
        className={clsx(
          "flex gap-3 p-3 transition active:scale-[0.99] max-[379px]:gap-2.5",
          review && "ring-2 ring-violet-400",
          job.status === "cancelled" && "opacity-70",
        )}
      >
        <div className="relative h-20 w-20 shrink-0 overflow-hidden rounded-xl bg-surface-2 max-[379px]:h-16 max-[379px]:w-16">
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
            <p className="truncate font-extrabold">{TIER_LABEL[job.service_tier]}</p>
            <p className="shrink-0 font-extrabold tabular-nums">{money(job.estimated_price)}</p>
          </div>
          <p className="truncate text-xs font-semibold text-ink-3">{BOOKING_LABEL[job.booking_type]}</p>
          <p className="mt-1 flex items-start gap-1 text-xs text-ink-2">
            <CalendarDays className="mt-px h-3.5 w-3.5 shrink-0" />
            {windowLabel(job.scheduled_window, job.scheduled_end)}
          </p>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <StatusBadge status={job.status} />
            <Pill className="whitespace-nowrap">
              <LayoutGrid className="h-3 w-3" />
              {live && total ? `${done}/${total} rooms` : `${total} room${total === 1 ? "" : "s"}`}
            </Pill>
            {job.deposit_amount > 0 && job.status !== "completed" && job.status !== "cancelled" && (
              <Pill className="whitespace-nowrap">
                <Wallet className="h-3 w-3" /> {money(job.deposit_amount)} deposit paid
              </Pill>
            )}
          </div>
          {review && <p className="mt-2 text-xs font-extrabold text-violet-700">Walk-through ready: review & approve</p>}
        </div>
        {/* The whole card is the link; drop the chevron on narrow phones to give the text room. */}
        <ChevronRight className="h-5 w-5 shrink-0 self-center text-ink-3 max-[379px]:hidden" />
      </Card>
    </Link>
  );
}
