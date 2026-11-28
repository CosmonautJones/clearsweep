"use client";

import Link from "next/link";
import { ChevronRight, PauseCircle } from "lucide-react";
import { Card, StatusBadge } from "@/components/ui";
import { areaOf, firstName, payoutOf } from "@/components/crew/crewData";
import { money, windowLabel } from "@/lib/format";
import type { Job } from "@/lib/types";

/** Shown across the crew area once the owner has deactivated this crew member. */
export function CrewPausedNotice() {
  return (
    <div role="status" className="flex items-start gap-3 rounded-2xl border border-amber-200 bg-amber-50 p-4 text-amber-950">
      <PauseCircle className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
      <div className="min-w-0">
        <p className="font-extrabold leading-snug">Your crew access is paused — contact BrightClean</p>
        <p className="mt-1 text-sm leading-snug text-amber-900">
          You can&apos;t go online or pick up new jobs right now. Jobs already assigned to you are still yours to finish.
        </p>
      </div>
    </div>
  );
}

/** Replaces the radar (open-job feed + go-online control) for a paused crew member. */
export function CrewPausedHome({ active }: { active: (Job & { customerName: string })[] }) {
  return (
    <div className="space-y-3">
      <h1 className="px-1 text-2xl font-extrabold tracking-tight">Radar</h1>
      {active.length > 0 ? (
        <>
          <h2 className="px-1 pt-2 text-[13px] font-bold uppercase tracking-wider text-ink-3">Your assigned jobs</h2>
          {active.map((j) => (
            <Link key={j.id} href={`/crew/jobs/${j.id}`} className="block">
              <Card className="flex items-center gap-3 p-4 active:scale-[0.99]">
                <div className="min-w-0 flex-1">
                  <p className="truncate font-extrabold">
                    {money(payoutOf(j))} · {firstName(j.customerName)} · {areaOf(j.address)}
                  </p>
                  <p className="mt-0.5 truncate text-sm text-ink-3">{windowLabel(j.scheduled_window, j.scheduled_end)}</p>
                  <StatusBadge status={j.status} className="mt-2" />
                </div>
                <ChevronRight className="h-5 w-5 shrink-0 text-ink-3" />
              </Card>
            </Link>
          ))}
        </>
      ) : (
        <p className="px-1 text-sm text-ink-3">You have no jobs in progress.</p>
      )}
      <Link href="/crew/jobs" className="flex min-h-11 items-center justify-center text-sm font-bold text-brand">
        See all my jobs
      </Link>
    </div>
  );
}
