"use client";

import Link from "next/link";
import { CalendarClock, ChevronRight, MapPin } from "lucide-react";
import { Card, StatusBadge } from "@/components/ui";
import { TIER_LABEL, money, windowLabel } from "@/lib/format";
import type { Job } from "@/lib/types";
import { areaOf, payoutOf } from "./crewData";

/** Compact job row for My Jobs / Earnings. */
export function CrewJobCard({ job, customerName, rooms }: { job: Job; customerName: string; rooms?: number }) {
  return (
    <Link href={`/crew/jobs/${job.id}`} className="block active:scale-[0.99]">
      <Card className="flex items-center gap-3 p-4">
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
          <div className="mt-0.5 flex items-center gap-1 truncate text-xs text-ink-3">
            <CalendarClock className="h-3.5 w-3.5 shrink-0" />
            {job.status === "completed" && job.completed_at
              ? `Completed ${new Date(job.completed_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}`
              : windowLabel(job.scheduled_window, job.scheduled_end)}
          </div>
        </div>
        <div className="text-right">
          <div className="text-xl font-black tracking-tight text-brand">{money(payoutOf(job))}</div>
          <div className="text-[11px] text-ink-3">payout</div>
        </div>
        <ChevronRight className="h-5 w-5 shrink-0 text-ink-3" />
      </Card>
    </Link>
  );
}
