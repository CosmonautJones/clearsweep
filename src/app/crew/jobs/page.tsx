"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Briefcase } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { LoadMore, moreLabel } from "@/components/ui/LoadMore";
import { PAGE_SIZE, visibleSlice } from "@/lib/jobsList";
import { CrewJobCard } from "@/components/crew/CrewJobCard";
import { byAttention, earnedAt, fetchNames, normalizeJob, pagedCrewJob, type CrewPagedJob, type NameMap } from "@/components/crew/crewData";
import { usePagedRpc } from "@/components/usePagedRpc";
import { supabase } from "@/lib/supabase";
import { useDebouncedCallback, useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import { isCrewPaused } from "@/lib/authLogic";
import type { Job } from "@/lib/types";

type JobRow = Job & { job_rooms?: { count: number }[] };
type CardRow = Job & { rooms?: number; customer?: string };

/**
 * A cleaner's cleans. On a 0.8.1 database the finished ones arrive 30 at a time
 * (`crew_jobs_page`); on an older one everything is read at once, as before, and the finished
 * sections are shown 30 at a time so the page stays light either way.
 */
export default function CrewMyJobsPage() {
  const { session, profile } = useAuth();
  const paused = isCrewPaused(profile);
  const uid = session?.user.id;
  const key = uid ?? "";

  // ---- 0.8.1: paged by the database ----
  const current = usePagedRpc<CrewPagedJob>("crew_jobs_page", { p_group: "current" }, pagedCrewJob, { key, limit: 100, enabled: !!uid });
  const completed = usePagedRpc<CrewPagedJob>("crew_jobs_page", { p_group: "completed" }, pagedCrewJob, { key, enabled: !!uid });
  const cancelledPaged = usePagedRpc<CrewPagedJob>("crew_jobs_page", { p_group: "cancelled" }, pagedCrewJob, { key, enabled: !!uid });
  const legacy = current.state === "missing" || completed.state === "missing" || cancelledPaged.state === "missing";

  // ---- Older database: every job at once ----
  const [jobs, setJobs] = useState<JobRow[] | null>(null);
  const [names, setNames] = useState<NameMap>({});
  const [error, setError] = useState<string | null>(null);
  // Finished cleans pile up (hundreds after a few months): 30 at a time keeps the page light.
  const [pages, setPages] = useState({ done: 1, cancelled: 1 });

  const load = useCallback(async () => {
    if (!uid || !legacy) return;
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
  }, [uid, legacy]);

  useEffect(() => {
    load();
  }, [load]);

  const refreshAll = useDebouncedCallback(() => {
    if (legacy) void load();
    else {
      void current.refresh();
      void completed.refresh();
      void cancelledPaged.refresh();
    }
  }, 300);
  useRealtime(uid ? [{ table: "jobs", filter: `crew_id=eq.${uid}` }] : [], refreshAll, [uid]);
  useEffect(() => {
    const onVis = () => document.visibilityState === "visible" && refreshAll();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [refreshAll]);

  const loading = legacy ? !jobs : current.state === "loading" || completed.state === "loading" || cancelledPaged.state === "loading";
  if (loading) return <PageLoader />;

  const mine: CardRow[] = legacy
    ? (jobs ?? []).map((j) => ({ ...j, rooms: j.job_rooms?.[0]?.count, customer: names[j.customer_id] }))
    : current.rows.map((j) => ({ ...j, rooms: j.room_count ?? undefined, customer: j.customer_name ?? undefined }));
  const active = mine
    .filter((j) => j.status === "touch_up" || j.status === "in_progress" || j.status === "scope_adjustment_pending")
    .sort(byAttention);
  const review = mine
    .filter((j) => j.status === "pending_review")
    .sort((a, b) => (a.auto_approve_at ?? "").localeCompare(b.auto_approve_at ?? ""));
  const upcoming = mine.filter((j) => j.status === "accepted");
  const touchUps = active.filter((j) => j.status === "touch_up").length;

  // Finished: the database's pages, or slices of the full list.
  const doneAll = legacy ? mine.filter((j) => j.status === "completed").sort((a, b) => (earnedAt(b) ?? "").localeCompare(earnedAt(a) ?? "")) : [];
  const cancelledAll = legacy ? mine.filter((j) => j.status === "cancelled") : [];
  const doneSlice = visibleSlice(doneAll, pages.done);
  const cancelledSlice = visibleSlice(cancelledAll, pages.cancelled);
  const asCards = (rows: CrewPagedJob[]): CardRow[] => rows.map((j) => ({ ...j, rooms: j.room_count ?? undefined, customer: j.customer_name ?? undefined }));
  const done = legacy ? doneSlice.shown : asCards(completed.rows);
  const cancelled = legacy ? cancelledSlice.shown : asCards(cancelledPaged.rows);
  const nothing = mine.length === 0 && done.length === 0 && cancelled.length === 0;

  const card = (j: CardRow) => <CrewJobCard key={j.id} job={j} customerName={j.customer ?? "Customer"} rooms={j.rooms} />;

  const section = (title: string, list: CardRow[], action?: React.ReactNode, more?: React.ReactNode) =>
    list.length > 0 && (
      <>
        <SectionTitle action={action}>{title}</SectionTitle>
        <div className="space-y-3">{list.map(card)}</div>
        {more}
      </>
    );

  return (
    <div>
      <h1 className="px-1 text-2xl font-extrabold tracking-tight">My Jobs</h1>
      <ErrorNote>{legacy ? error : (current.error ?? completed.error ?? cancelledPaged.error)}</ErrorNote>

      {nothing && (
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
      {section(
        legacy && doneAll.length > PAGE_SIZE ? `Completed · ${doneAll.length}` : "Completed",
        done,
        undefined,
        legacy
          ? doneSlice.rest > 0 && <LoadMore auto={false} className="pt-3" label={moreLabel(doneSlice.rest, PAGE_SIZE)} onMore={() => setPages((p) => ({ ...p, done: p.done + 1 }))} />
          : completed.hasMore && <LoadMore auto={false} className="pt-3" label="Show more completed" loading={completed.loadingMore} onMore={completed.loadMore} />,
      )}
      {section(
        legacy && cancelledAll.length > PAGE_SIZE ? `Cancelled · ${cancelledAll.length}` : "Cancelled",
        cancelled,
        undefined,
        legacy
          ? cancelledSlice.rest > 0 && <LoadMore auto={false} className="pt-3" label={moreLabel(cancelledSlice.rest, PAGE_SIZE)} onMore={() => setPages((p) => ({ ...p, cancelled: p.cancelled + 1 }))} />
          : cancelledPaged.hasMore && <LoadMore auto={false} className="pt-3" label="Show more cancelled" loading={cancelledPaged.loadingMore} onMore={cancelledPaged.loadMore} />,
      )}
    </div>
  );
}
