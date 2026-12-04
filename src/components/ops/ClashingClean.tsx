"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { CalendarClock, ChevronRight } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { windowLabel } from "@/lib/format";
import { fetchNames } from "@/components/crew/crewData";

interface Other {
  id: string;
  scheduled_window: string;
  scheduled_end: string | null;
  customer_id: string;
  address: string | null;
}

/**
 * The clean that is in the way when the database refuses an accept / assignment because the cleaner
 * already has one in that arrival window (CS012): whose it is, when, and a link to it.
 * Shows the link alone if the details can't be read; nothing without an id.
 */
export function ClashingClean({
  jobId,
  who,
  onNavigate,
}: {
  /** The other clean, from the refusal's `details`. */
  jobId: string | null;
  /** Who is looking: a cleaner opens their own job page, the owner the job's sheet. */
  who: "crew" | "owner";
  onNavigate?: () => void;
}) {
  const [other, setOther] = useState<(Other & { customer: string | null }) | null>(null);
  useEffect(() => {
    setOther(null);
    if (!jobId) return;
    let alive = true;
    void (async () => {
      try {
        const sb = supabase();
        const { data } = await sb.from("jobs").select("id, scheduled_window, scheduled_end, customer_id, address").eq("id", jobId).maybeSingle();
        if (!data || !alive) return;
        const row = data as Other;
        let customer: string | null = null;
        if (who === "owner") {
          const { data: p } = await sb.from("profiles").select("full_name").eq("id", row.customer_id).maybeSingle();
          customer = (p as { full_name?: string } | null)?.full_name ?? null;
        } else customer = (await fetchNames([row.customer_id]).catch(() => ({}) as Record<string, string>))[row.customer_id] ?? null;
        if (alive) setOther({ ...row, customer });
      } catch {
        // The link below still works without the details.
      }
    })();
    return () => {
      alive = false;
    };
  }, [jobId, who]);

  if (!jobId) return null;
  return (
    <Link
      href={who === "crew" ? `/crew/jobs/${jobId}` : `/owner/jobs?job=${jobId}`}
      onClick={onNavigate}
      className="flex min-h-14 items-center gap-3 rounded-2xl border border-amber-300 bg-amber-50 px-3 py-2.5 text-left text-amber-950 transition hover:border-amber-400 active:scale-[0.99]"
    >
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-800">
        <CalendarClock className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-[11px] font-bold uppercase tracking-wider text-amber-800">The clean in the way</span>
        <span className="block font-bold leading-snug [overflow-wrap:anywhere]">{other ? (other.customer ?? "Another clean") : "Open that clean"}</span>
        {other && <span className="block text-xs leading-snug text-amber-900">{windowLabel(other.scheduled_window, other.scheduled_end)}</span>}
      </span>
      <ChevronRight aria-hidden className="h-4 w-4 shrink-0 text-amber-800" />
    </Link>
  );
}
