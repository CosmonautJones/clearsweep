"use client";

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import { num, type Job, type JobRoom, type JobStatus } from "@/lib/types";

export type JobWithRooms = Job & { job_rooms: JobRoom[] };

/** Postgres numerics can arrive as strings — normalize a job row. */
export function normalizeJob<T extends Job>(j: T): T {
  return {
    ...j,
    estimated_price: num(j.estimated_price),
    estimated_duration_mins: num(j.estimated_duration_mins),
    crew_payout: num(j.crew_payout),
    credits_redeemed: num(j.credits_redeemed),
  };
}

export function sortRooms(rooms: JobRoom[] | null | undefined): JobRoom[] {
  return [...(rooms ?? [])].sort((a, b) => a.sort_order - b.sort_order);
}

export function roomProgress(rooms: JobRoom[]) {
  const done = rooms.filter((r) => r.is_completed).length;
  return { done, total: rooms.length, pct: rooms.length ? Math.round((done / rooms.length) * 100) : 0 };
}

/**
 * Index into CUSTOMER_STEPS. A pending scope change sits on the step it came from
 * (in progress if the crew already started, otherwise crew assigned).
 */
export function customerStepIndex(job: Pick<Job, "status" | "started_at">): number {
  const map: Record<JobStatus, number> = {
    open: 0,
    accepted: 1,
    in_progress: 2,
    scope_adjustment_pending: job.started_at ? 2 : 1,
    completed: 3,
  };
  return map[job.status];
}

/** First photo to show as a job thumbnail (after photo once done, otherwise the customer's scope photo). */
export function jobThumb(job: JobWithRooms): string | null {
  const rooms = sortRooms(job.job_rooms);
  if (job.status === "completed") {
    const after = rooms.find((r) => r.crew_after_photo_url)?.crew_after_photo_url;
    if (after) return after;
  }
  return rooms.find((r) => r.customer_photo_url)?.customer_photo_url ?? rooms.find((r) => r.crew_after_photo_url)?.crew_after_photo_url ?? null;
}

/** All of the signed-in customer's jobs (newest first) with rooms, kept live. */
export function useMyJobs(uid: string | undefined) {
  const [jobs, setJobs] = useState<JobWithRooms[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!uid) return;
    const { data, error } = await supabase()
      .from("jobs")
      .select("*, job_rooms(*)")
      .eq("customer_id", uid)
      .order("created_at", { ascending: false });
    if (error) {
      setError(errMsg(error));
      setJobs((prev) => prev ?? []);
      return;
    }
    setError(null);
    setJobs(
      ((data ?? []) as JobWithRooms[]).map((j) => ({ ...normalizeJob(j), job_rooms: sortRooms(j.job_rooms) })),
    );
  }, [uid]);

  useEffect(() => {
    load();
  }, [load]);

  // job_rooms can't be filtered by customer; RLS limits events to rooms this user can see.
  useRealtime(
    uid ? [{ table: "jobs", filter: `customer_id=eq.${uid}` }, { table: "job_rooms" }] : [],
    () => load(),
    [uid, load],
  );

  return { jobs, error, reload: load };
}
