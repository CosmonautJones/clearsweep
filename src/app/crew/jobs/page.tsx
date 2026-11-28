"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Briefcase } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { CrewJobCard } from "@/components/crew/CrewJobCard";
import { byAttention, earnedAt, fetchNames, normalizeJob, type NameMap } from "@/components/crew/crewData";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import { isCrewPaused } from "@/lib/authLogic";
import type { Job } from "@/lib/types";

type JobRow = Job & { job_rooms?: { count: number }[] };

export default function CrewMyJobsPage() {
  const { session, profile } = useAuth();
  const paused = isCrewPaused(profile);
  const uid = session?.user.id;
  const [jobs, setJobs] = useState<JobRow[] | null>(null);
  const [names, setNames] = useState<NameMap>({});
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!uid) return;
    const { data, error: e } = await supabase()
      .from("jobs")
      .select("*, job_rooms(count)")
      .eq("crew_id", uid)
      .order("scheduled_window", { ascending: true });
    if (e) {
      // Keep the last good list on transient errors.
      setError(errMsg(e));
      setJobs((j) => j ?? []);
      return;
    }
    const rows = ((data ?? []) as JobRow[]).map((j) => ({ ...normalizeJob(j), job_rooms: j.job_rooms }));
    const n = await fetchNames(rows.map((j) => j.customer_id)).catch(() => ({}) as NameMap);
    setNames((prev) => ({ ...prev, ...n }));
    setJobs(rows);
    setError(null);
  }, [uid]);

  useEffect(() => {
    load();
  }, [load]);
  useRealtime(uid ? [{ table: "jobs", filter: `crew_id=eq.${uid}` }] : [], () => load(), [uid, load]);
  useEffect(() => {
    const onVis = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [load]);

  if (!jobs) return <PageLoader />;

  const active = jobs
    .filter((j) => j.status === "touch_up" || j.status === "in_progress" || j.status === "scope_adjustment_pending")
    .sort(byAttention);
  const review = jobs
    .filter((j) => j.status === "pending_review")
    .sort((a, b) => (a.auto_approve_at ?? "").localeCompare(b.auto_approve_at ?? ""));
  const upcoming = jobs.filter((j) => j.status === "accepted");
  const done = jobs
    .filter((j) => j.status === "completed")
    .sort((a, b) => (earnedAt(b) ?? "").localeCompare(earnedAt(a) ?? ""));
  const cancelled = jobs.filter((j) => j.status === "cancelled");
  const touchUps = active.filter((j) => j.status === "touch_up").length;

  const card = (j: JobRow) => (
    <CrewJobCard key={j.id} job={j} customerName={names[j.customer_id] ?? "Customer"} rooms={j.job_rooms?.[0]?.count} />
  );

  const section = (title: string, list: JobRow[], action?: React.ReactNode) =>
    list.length > 0 && (
      <>
        <SectionTitle action={action}>{title}</SectionTitle>
        <div className="space-y-3">{list.map(card)}</div>
      </>
    );

  return (
    <div>
      <h1 className="px-1 text-2xl font-extrabold tracking-tight">My Jobs</h1>
      <ErrorNote>{error}</ErrorNote>

      {jobs.length === 0 && (
        <EmptyState
          icon={<Briefcase className="h-10 w-10" />}
          title="No jobs yet"
          body={paused ? "Jobs assigned to you show up here." : "Accept a job from the radar and it shows up here."}
          action={
            paused ? undefined : (
              <Link href="/crew" className="text-sm font-bold text-brand">
                Open Radar
              </Link>
            )
          }
        />
      )}

      {section(
        "Active now",
        active,
        touchUps > 0 ? (
          <span className="rounded-full bg-orange-100 px-2 py-0.5 text-[11px] font-extrabold text-orange-800">
            {touchUps} need{touchUps === 1 ? "s" : ""} attention
          </span>
        ) : undefined,
      )}
      {section("Awaiting customer review", review)}
      {section("Upcoming", upcoming)}
      {section("Completed", done)}
      {section("Cancelled", cancelled)}
    </div>
  );
}
