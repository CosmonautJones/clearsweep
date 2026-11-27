"use client";

import clsx from "clsx";
import { AlertTriangle, Check, Wrench } from "lucide-react";
import { Card } from "@/components/ui";
import { BOOKING_LABEL, CUSTOMER_STEPS, STATUS_LABEL, TIER_LABEL, money, timeAgo, windowLabel } from "@/lib/format";
import type { Job } from "@/lib/types";
import { customerStepIndex } from "../data";

/** Gemini-style header card: status pill, title, 5-step progress (Looking → Assigned → Cleaning → Walk-through → Done). */
export function StatusBar({ job }: { job: Job }) {
  const idx = customerStepIndex(job);
  const scope = job.status === "scope_adjustment_pending";
  const touchUp = job.status === "touch_up";
  const done = job.status === "completed";
  const stamps = [job.created_at, job.accepted_at, job.started_at, job.submitted_at, job.completed_at];
  if (idx < 0) return null;

  return (
    <Card className="p-4">
      <div className="mb-2 flex flex-wrap items-center gap-2">
        <span
          className={clsx(
            "rounded-full px-2.5 py-0.5 text-[11px] font-extrabold uppercase tracking-wide",
            done ? "bg-emerald-100 text-emerald-800" : "bg-brand-soft text-brand-dark",
          )}
        >
          {idx + 1}. {CUSTOMER_STEPS[idx].label}
        </span>
        {scope && (
          <span className="inline-flex items-center gap-1 rounded-full bg-orange-100 px-2.5 py-0.5 text-[11px] font-extrabold text-orange-800">
            <AlertTriangle className="h-3 w-3" /> Scope change pending
          </span>
        )}
        {touchUp && (
          <span className="inline-flex items-center gap-1 rounded-full bg-orange-100 px-2.5 py-0.5 text-[11px] font-extrabold text-orange-800">
            <Wrench className="h-3 w-3" /> Touch-up
          </span>
        )}
      </div>
      <h2 className="text-lg font-extrabold leading-tight">{STATUS_LABEL[job.status]}</h2>
      <p className="mt-0.5 text-xs text-ink-3">
        {TIER_LABEL[job.service_tier]} · {BOOKING_LABEL[job.booking_type]} · {windowLabel(job.scheduled_window, job.scheduled_end)} ·{" "}
        {money(job.estimated_price)}
      </p>

      <ol className="mt-4 grid grid-cols-5 gap-1.5">
        {CUSTOMER_STEPS.map((s, i) => {
          const reached = i < idx || done;
          const current = i === idx && !done;
          const orange = current && (scope || touchUp);
          return (
            <li key={s.key} className="min-w-0" title={s.label}>
              <span
                className={clsx(
                  "block h-1.5 rounded-full transition-colors duration-500",
                  reached ? "bg-brand" : current ? (orange ? "bg-orange-400 animate-pulse" : "bg-brand animate-pulse") : "bg-line",
                )}
              />
              <span
                className={clsx(
                  "mt-1.5 flex items-center gap-0.5 text-[10px] font-bold leading-tight",
                  reached || current ? "text-ink" : "text-ink-3",
                )}
              >
                {reached && <Check className="h-3 w-3 shrink-0 text-brand max-[379px]:hidden" />}
                <span className="truncate">{s.short}</span>
                <span className="sr-only"> ({s.label})</span>
              </span>
              {stamps[i] && (reached || current) && (
                <span className="block truncate text-[10px] text-ink-3">{timeAgo(stamps[i]!)}</span>
              )}
            </li>
          );
        })}
      </ol>
    </Card>
  );
}
