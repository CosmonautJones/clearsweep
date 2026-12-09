"use client";

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { useDebouncedCallback, useRealtime } from "@/lib/realtime";
import { liveRoomFilter } from "./liveRoomFilter";
import { usePagedRpc } from "@/components/usePagedRpc";
import { errMsg } from "@/lib/format";
import { num, type Job, type JobPhoto, type JobRoom, type JobStatus, type SubscriptionPlan } from "@/lib/types";

export type JobWithRooms = Job & { job_rooms: JobRoom[] };

const numOrNull = (v: unknown) => (v === null || v === undefined ? null : num(v));

/** Postgres numerics arrive as strings — normalize a job row. */
export function normalizeJob<T extends Job>(j: T): T {
  return {
    ...j,
    estimated_price: num(j.estimated_price),
    estimated_duration_mins: num(j.estimated_duration_mins),
    crew_payout: num(j.crew_payout),
    credits_redeemed: num(j.credits_redeemed),
    clean_subtotal: num(j.clean_subtotal),
    travel_fee: num(j.travel_fee),
    travel_fee_cleaner: num(j.travel_fee_cleaner),
    rush_fee: num(j.rush_fee),
    deposit_amount: num(j.deposit_amount),
    distance_miles: numOrNull(j.distance_miles),
    sqft: numOrNull(j.sqft),
    bedrooms: numOrNull(j.bedrooms),
    bathrooms: numOrNull(j.bathrooms),
    labor_hours: numOrNull(j.labor_hours),
    flooring: j.flooring ?? [],
  };
}

export function sortRooms(rooms: JobRoom[] | null | undefined): JobRoom[] {
  return [...(rooms ?? [])]
    .map((r) => ({ ...r, checkpoints: Array.isArray(r.checkpoints) ? r.checkpoints : [] }))
    .sort((a, b) => a.sort_order - b.sort_order);
}

export function roomProgress(rooms: JobRoom[]) {
  const done = rooms.filter((r) => r.is_completed).length;
  return { done, total: rooms.length, pct: rooms.length ? Math.round((done / rooms.length) * 100) : 0 };
}

export function checkpointProgress(room: Pick<JobRoom, "checkpoints">) {
  const list = room.checkpoints ?? [];
  return { done: list.filter((c) => c.done).length, total: list.length };
}

/** Balance still owed after the deposit. */
export const balanceOf = (job: Pick<Job, "estimated_price" | "deposit_amount">) =>
  Math.max(0, Math.round((job.estimated_price - job.deposit_amount) * 100) / 100);

/**
 * Index into CUSTOMER_STEPS (Looking → Assigned → Cleaning → Walk-through → Done).
 * touch_up sits on Cleaning; a pending scope change sits on the step it came from. Cancelled = -1.
 */
export function customerStepIndex(job: Pick<Job, "status" | "started_at">): number {
  const map: Record<JobStatus, number> = {
    open: 0,
    accepted: 1,
    in_progress: 2,
    touch_up: 2,
    scope_adjustment_pending: job.started_at ? 2 : 1,
    pending_review: 3,
    completed: 4,
    cancelled: -1,
  };
  return map[job.status];
}

export const OPEN_STATUSES: JobStatus[] = [
  "open",
  "accepted",
  "in_progress",
  "scope_adjustment_pending",
  "pending_review",
  "touch_up",
];
export const isOpenStatus = (s: JobStatus) => OPEN_STATUSES.includes(s);

/** Lower = more urgent. Things that need the customer first, then live work, then waiting. */
const ACTIVE_RANK: Partial<Record<JobStatus, number>> = {
  pending_review: 0,
  scope_adjustment_pending: 0,
  in_progress: 1,
  touch_up: 1,
  accepted: 2,
  open: 3,
};

/** The single most relevant not-yet-finished clean (or undefined). */
export function pickActiveJob<T extends Job>(jobs: T[]): T | undefined {
  return jobs
    .filter((j) => isOpenStatus(j.status))
    .sort(
      (a, b) =>
        (ACTIVE_RANK[a.status] ?? 9) - (ACTIVE_RANK[b.status] ?? 9) ||
        a.scheduled_window.localeCompare(b.scheduled_window),
    )[0];
}

/** First photo to show as a job thumbnail (After once cleaned, otherwise the customer's scope photo). */
export function jobThumb(job: JobWithRooms): string | null {
  const rooms = sortRooms(job.job_rooms);
  if (job.status === "completed" || job.status === "pending_review") {
    const after = rooms.find((r) => r.crew_after_photo_url)?.crew_after_photo_url;
    if (after) return after;
  }
  return (
    rooms.find((r) => r.customer_photo_url)?.customer_photo_url ??
    rooms.find((r) => r.crew_after_photo_url)?.crew_after_photo_url ??
    null
  );
}

/** A row of `customer_jobs_page` (0.8.1): the job without its `quote`, with its rooms. */
function pagedCustomerJob(r: Record<string, unknown>): JobWithRooms & { sort_at: string | null } {
  const j = normalizeJob({ quote: null, ...r } as unknown as JobWithRooms);
  return { ...j, job_rooms: sortRooms(j.job_rooms), sort_at: typeof r.sort_at === "string" ? r.sort_at : j.scheduled_window };
}

/**
 * The signed-in customer's cleans with their rooms, kept live.
 *
 * On a 0.8.1 database: every clean that isn't finished, plus (scope "all") the finished ones 30 at a
 * time, newest scheduled first, with `loadMorePast`. `scope: "current"` skips the finished ones (Home
 * only looks at what is still ahead). On an older database: everything at once, as before.
 */
export function useMyJobs(uid: string | undefined, scope: "all" | "current" = "all") {
  const key = uid ?? "";
  const current = usePagedRpc("customer_jobs_page", { p_group: "current" }, pagedCustomerJob, { key, limit: 100, enabled: !!uid });
  const past = usePagedRpc("customer_jobs_page", { p_group: "past" }, pagedCustomerJob, { key, limit: 30, enabled: !!uid && scope === "all" });
  const legacy = current.state === "missing" || past.state === "missing";

  const [all, setAll] = useState<JobWithRooms[] | null>(null);
  const [legacyError, setLegacyError] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    if (!uid || !legacy) return;
    const { data, error } = await supabase()
      .from("jobs")
      .select("*, job_rooms(*)")
      .eq("customer_id", uid)
      .order("created_at", { ascending: false });
    if (error) {
      setLegacyError(errMsg(error));
      setAll((prev) => prev ?? []);
      return;
    }
    setLegacyError(null);
    setAll(((data ?? []) as JobWithRooms[]).map((j) => ({ ...normalizeJob(j), job_rooms: sortRooms(j.job_rooms) })));
  }, [uid, legacy]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const refreshCurrent = current.refresh;
  const refreshPast = past.refresh;
  const load = useCallback(async () => {
    if (legacy) return loadAll();
    await Promise.all([refreshCurrent(), scope === "all" ? refreshPast() : null]);
  }, [legacy, loadAll, refreshCurrent, refreshPast, scope]);
  const reloadSoon = useDebouncedCallback(load, 250);

  // Rooms change only on cleans still under way, so listen to those cleans' rooms alone. An unfiltered
  // job_rooms listener made the database check every room change in the business against every customer.
  const roomFilter = liveRoomFilter(legacy ? all : current.rows);
  useRealtime(
    uid ? [{ table: "jobs", filter: `customer_id=eq.${uid}` }, ...(roomFilter ? [{ table: "job_rooms" as const, filter: roomFilter }] : [])] : [],
    () => reloadSoon(),
    [uid, reloadSoon, roomFilter],
  );

  const waiting = current.state === "loading" || (scope === "all" && past.state === "loading");
  const jobs: JobWithRooms[] | null = legacy ? all : waiting ? null : [...current.rows, ...(scope === "all" ? past.rows : [])];
  return {
    jobs,
    error: legacy ? legacyError : (current.error ?? past.error),
    reload: load,
    /** True when the finished cleans come in pages (then they are already in list order). */
    paged: !legacy,
    pastHasMore: !legacy && scope === "all" && past.hasMore,
    loadingMorePast: past.loadingMore,
    loadMorePast: past.loadMore,
  };
}

/** Subscription plans (Essential / Plus / Premium), numerics normalized. */
export function useSubscriptionPlans() {
  const [plans, setPlans] = useState<SubscriptionPlan[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    supabase()
      .from("subscription_plans")
      .select("*")
      .order("sort")
      .then(({ data, error: e }) => {
        if (!alive) return;
        if (e) {
          setError(errMsg(e));
          setPlans([]);
          return;
        }
        setPlans(
          ((data ?? []) as SubscriptionPlan[]).map((p) => ({
            ...p,
            visits_per_month: num(p.visits_per_month),
            maintenance_discount: num(p.maintenance_discount),
            deep_credits_per_year: num(p.deep_credits_per_year),
            rush_discount: num(p.rush_discount),
            perks: p.perks ?? [],
          })),
        );
      });
    return () => {
      alive = false;
    };
  }, []);
  return { plans, error };
}

/** Guided detail shots for a job, grouped by room id. */
export function groupPhotos(photos: JobPhoto[]) {
  const m = new Map<string, JobPhoto[]>();
  for (const p of photos) {
    const arr = m.get(p.room_id) ?? [];
    arr.push(p);
    m.set(p.room_id, arr);
  }
  return m;
}

export const roomKey = (name: string) => name.trim().toLowerCase();
