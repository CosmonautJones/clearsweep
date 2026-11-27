"use client";

import clsx from "clsx";
import { AlertTriangle, Check } from "lucide-react";
import { Card, StatusBadge } from "@/components/ui";
import { CUSTOMER_STEPS, timeAgo } from "@/lib/format";
import type { Job } from "@/lib/types";
import { customerStepIndex } from "../data";

/** Live 4-step status bar: Looking for Crew → Crew Assigned → Cleaning in Progress → Completed. */
export function StatusBar({ job }: { job: Job }) {
  const idx = customerStepIndex(job);
  const pending = job.status === "scope_adjustment_pending";
  const stamps = [job.created_at, job.accepted_at, job.started_at, job.completed_at];

  return (
    <Card className="p-4">
      <div className="mb-4 flex items-center justify-between gap-2">
        <p className="text-lg font-extrabold">{CUSTOMER_STEPS[idx].label}</p>
        {pending ? (
          <span className="inline-flex items-center gap-1 rounded-full bg-orange-100 px-2.5 py-1 text-xs font-semibold text-orange-800">
            <AlertTriangle className="h-3.5 w-3.5" /> Scope change pending
          </span>
        ) : (
          <StatusBadge status={job.status} />
        )}
      </div>
      <ol className="grid grid-cols-4">
        {CUSTOMER_STEPS.map((s, i) => {
          const done = i < idx || job.status === "completed";
          const on = i === idx && job.status !== "completed";
          return (
            <li key={s.key} className="relative flex flex-col items-center text-center">
              {i > 0 && (
                <span
                  className={clsx(
                    "absolute right-1/2 top-3.5 h-1 w-full -translate-y-1/2 rounded-full transition-colors duration-500",
                    i <= idx ? "bg-brand" : "bg-surface-2",
                  )}
                />
              )}
              <span
                className={clsx(
                  "relative z-10 flex h-7 w-7 items-center justify-center rounded-full border-2 text-xs font-bold transition-colors duration-500",
                  done && "border-brand bg-brand text-white",
                  on && (pending ? "border-orange-400 bg-orange-50 text-orange-700" : "border-brand bg-white text-brand"),
                  !done && !on && "border-line bg-white text-ink-3",
                )}
              >
                {done ? (
                  <Check className="h-4 w-4" />
                ) : on ? (
                  <span className={clsx("h-2.5 w-2.5 animate-pulse rounded-full", pending ? "bg-orange-500" : "bg-brand")} />
                ) : (
                  i + 1
                )}
              </span>
              <span className={clsx("mt-1.5 text-[11px] font-semibold leading-tight", i <= idx ? "text-ink" : "text-ink-3")}>
                {s.label}
              </span>
              {stamps[i] && i <= idx && <span className="text-[10px] text-ink-3">{timeAgo(stamps[i]!)}</span>}
            </li>
          );
        })}
      </ol>
    </Card>
  );
}
