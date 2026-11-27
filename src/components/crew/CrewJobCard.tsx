"use client";

import Link from "next/link";
import clsx from "clsx";
import { AlertTriangle, CalendarClock, ChevronRight, Hourglass, MapPin } from "lucide-react";
import { Card, StatusBadge } from "@/components/ui";
import { TIER_LABEL, money, windowLabel } from "@/lib/format";
import type { Job } from "@/lib/types";
import { areaOf, earnedAt, payoutOf, timeLeft, travelShareOf } from "./crewData";

const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" });

/** Compact job row for My Jobs / Earnings. */
export function CrewJobCard({ job, customerName, rooms }: { job: Job; customerName: string; rooms?: number }) {
  const attention = job.status === "touch_up";
  const travel = travelShareOf(job);
  const left = job.status === "pending_review" ? timeLeft(job.auto_approve_at) : null;
  const done = job.status === "completed" ? earnedAt(job) : null;
  return (
    <Link href={`/crew/jobs/${job.id}`} className="block active:scale-[0.99]">
      <Card className={clsx("flex items-center gap-3 p-4", attention && "border-orange-300 ring-1 ring-orange-200")}>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <StatusBadge status={job.status} />
            <span className="truncate text-xs font-semibold text-ink-3">{TIER_LABEL[job.service_tier]}</span>
          </div>
          <div className="mt-1.5 truncate font-bold">{customerName}</div>
          <div className="mt-0.5 flex items-center gap-1 truncate text-xs text-ink-3">
            <MapPin className="h-3.5 w-3.5 shrink-0" /> {areaOf(job.address)}
            {rooms != null && ` · ${rooms} room${rooms === 1 ? "" : "s"}`}
          </div>
          {attention ? (
            <div className="mt-1 flex items-center gap-1 text-xs font-bold text-orange-700">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" /> Customer requested a touch-up
            </div>
          ) : job.status === "pending_review" ? (
            <div className="mt-0.5 flex items-center gap-1 truncate text-xs font-semibold text-violet-700">
              <Hourglass className="h-3.5 w-3.5 shrink-0" /> {left ? `Auto-approves in ${left}` : "Auto-approval due"}
            </div>
          ) : (
            <div className="mt-0.5 flex items-center gap-1 truncate text-xs text-ink-3">
              <CalendarClock className="h-3.5 w-3.5 shrink-0" />
              {done ? `Completed ${shortDate(done)}` : windowLabel(job.scheduled_window, job.scheduled_end)}
            </div>
          )}
        </div>
        <div className="text-right">
          <div className={clsx("text-xl font-black tracking-tight tabular-nums", job.status === "cancelled" ? "text-ink-3 line-through" : "text-brand")}>
            {money(payoutOf(job))}
          </div>
          <div className="text-[11px] text-ink-3">{travel > 0 ? `incl. ${money(travel)} travel` : "payout"}</div>
        </div>
        <ChevronRight className="h-5 w-5 shrink-0 text-ink-3" />
      </Card>
    </Link>
  );
}
