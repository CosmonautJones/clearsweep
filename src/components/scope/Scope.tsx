"use client";
import type { Job } from "@/lib/types";
// STUB — owned by the shared agent.
/** CUSTOMER: live prompt for a pending scope adjustment on this job (Approve / Decline). Renders null if none pending. Also lists past adjustments compactly. */
export function ScopeAdjustmentPrompt(_props: { job: Job }) {
  return null;
}
/** CREW: "Request Scope Adjustment" button + form sheet (revised price, time, reason). Disabled unless job is accepted / in_progress. Shows pending state live. */
export function ScopeAdjustmentButton(_props: { job: Job; className?: string }) {
  return null;
}
