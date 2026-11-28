"use client";

import { useEffect, useState } from "react";
import { KeyRound } from "lucide-react";
import { readEntryNotes } from "@/lib/jobAccess";
import type { JobStatus } from "@/lib/types";

/** The door code is only needed while the job is still to be worked. */
const ACTIVE: JobStatus[] = ["accepted", "in_progress", "scope_adjustment_pending", "touch_up"];

/**
 * Customer's entry instructions, for the ASSIGNED cleaner's job view only (never on open-job cards;
 * the database refuses them to anyone else). Renders nothing when there are none.
 */
export function EntryNotes({ jobId, status }: { jobId: string; status: JobStatus }) {
  const active = ACTIVE.includes(status);
  const [loaded, setLoaded] = useState<{ jobId: string; notes: string | null } | null>(null);

  useEffect(() => {
    if (!active) return;
    let alive = true;
    const load = () => void readEntryNotes(jobId).then((notes) => alive && setLoaded({ jobId, notes }));
    load();
    // The customer can change these until the clean starts: re-read when the cleaner comes back to the tab.
    const onVisible = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      alive = false;
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [jobId, active, status]);

  const notes = active && loaded?.jobId === jobId ? loaded.notes : null;
  if (!notes) return null;
  return (
    <div className="mt-3 flex gap-3 rounded-2xl border border-brand/30 bg-brand-soft px-4 py-3 text-brand-dark">
      <KeyRound className="mt-0.5 h-5 w-5 shrink-0" />
      <div className="min-w-0 text-sm">
        <p className="font-extrabold">Entry instructions</p>
        <p className="mt-0.5 whitespace-pre-wrap break-words text-ink">{notes}</p>
        <p className="mt-1 text-xs text-ink-3">Private to this job. Don&apos;t share or save it elsewhere.</p>
      </div>
    </div>
  );
}
