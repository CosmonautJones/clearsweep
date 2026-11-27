"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Briefcase } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { CrewJobCard } from "@/components/crew/CrewJobCard";
import { fetchNames, normalizeJob, type NameMap } from "@/components/crew/crewData";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import type { Job } from "@/lib/types";

type JobRow = Job & { job_rooms?: { count: number }[] };

export default function CrewMyJobsPage() {
  const { session } = useAuth();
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
      setError(errMsg(e));
      setJobs((j) => j ?? []);
      return;
    }
    const rows = ((data ?? []) as JobRow[]).map((j) => ({ ...normalizeJob(j), job_rooms: j.job_rooms }));
    setNames(await fetchNames(rows.map((j) => j.customer_id)));
    setJobs(rows);
    setError(null);
  }, [uid]);

  useEffect(() => {
    load();
  }, [load]);
  useRealtime(uid ? [{ table: "jobs", filter: `crew_id=eq.${uid}` }] : [], () => load(), [uid, load]);

  if (!jobs) return <PageLoader />;

  const active = jobs.filter((j) => j.status === "in_progress" || j.status === "scope_adjustment_pending");
  const upcoming = jobs.filter((j) => j.status === "accepted");
  const done = jobs
    .filter((j) => j.status === "completed")
    .sort((a, b) => (b.completed_at ?? "").localeCompare(a.completed_at ?? ""));

  const card = (j: JobRow) => (
    <CrewJobCard key={j.id} job={j} customerName={names[j.customer_id] ?? "Customer"} rooms={j.job_rooms?.[0]?.count} />
  );

  return (
    <div>
      <h1 className="px-1 text-2xl font-extrabold tracking-tight">My Jobs</h1>
      <ErrorNote>{error}</ErrorNote>

      {jobs.length === 0 && (
        <EmptyState
          icon={<Briefcase className="h-10 w-10" />}
          title="No jobs yet"
          body="Accept a job from the radar and it shows up here."
          action={
            <Link href="/crew" className="text-sm font-bold text-brand">
              Open Radar
            </Link>
          }
        />
      )}

      {active.length > 0 && (
        <>
          <SectionTitle>Active now</SectionTitle>
          <div className="space-y-3">{active.map(card)}</div>
        </>
      )}
      {upcoming.length > 0 && (
        <>
          <SectionTitle>Upcoming</SectionTitle>
          <div className="space-y-3">{upcoming.map(card)}</div>
        </>
      )}
      {done.length > 0 && (
        <>
          <SectionTitle>Completed</SectionTitle>
          <div className="space-y-3">{done.map(card)}</div>
        </>
      )}
    </div>
  );
}
