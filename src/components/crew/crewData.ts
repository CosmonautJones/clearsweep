"use client";

import { supabase } from "@/lib/supabase";
import type { Checkpoint, Job, JobPhoto, JobRoom, JobStatus, Profile } from "@/lib/types";
import { num } from "@/lib/types";

/** Statuses where the crew is on the hook for a job (shown in the radar's active banner). */
export const ACTIVE_STATUSES: JobStatus[] = [
  "accepted",
  "in_progress",
  "scope_adjustment_pending",
  "touch_up",
  "pending_review",
];
/** Statuses where the crew is on-site and may upload photos / tick checkpoints. */
export const WORKING_STATUSES: JobStatus[] = ["in_progress", "scope_adjustment_pending", "touch_up"];
/** submit_job is only allowed from these. */
export const SUBMITTABLE_STATUSES: JobStatus[] = ["in_progress", "touch_up"];

/** Banner priority: the job that most needs the crew's attention first. */
const PRIORITY: Partial<Record<JobStatus, number>> = {
  touch_up: 0,
  in_progress: 1,
  scope_adjustment_pending: 2,
  accepted: 3,
  pending_review: 4,
};
export const byAttention = (a: Pick<Job, "status" | "scheduled_window">, b: Pick<Job, "status" | "scheduled_window">) =>
  (PRIORITY[a.status] ?? 9) - (PRIORITY[b.status] ?? 9) || a.scheduled_window.localeCompare(b.scheduled_window);

export type NameMap = Record<string, string>;

export const firstName = (full?: string | null) => (full ?? "").trim().split(/\s+/)[0] || "Customer";

/** "1020 Packard St, Ann Arbor, MI 48104" → "Ann Arbor". Falls back to the street. */
export function areaOf(address?: string | null) {
  if (!address) return "Nearby";
  const parts = address.split(",").map((s) => s.trim()).filter(Boolean);
  return parts[1] ?? parts[0];
}

/** Turn-by-turn directions from wherever the cleaner is now (opens the Google Maps app on phones that have it). */
export const mapsUrl = (address: string) =>
  `https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}&travelmode=driving`;

/** Total crew payout (clean share + travel share). */
export const payoutOf = (j: Pick<Job, "crew_payout">) => num(j.crew_payout);
/** Crew's travel share (already included in crew_payout). */
export const travelShareOf = (j: Pick<Job, "travel_fee_cleaner">) => num(j.travel_fee_cleaner);
/** Crew's cleaning share = payout minus travel share. */
export const cleanShareOf = (j: Pick<Job, "crew_payout" | "travel_fee_cleaner">) =>
  Math.max(0, Math.round((payoutOf(j) - travelShareOf(j)) * 100) / 100);

/** 0.8: tips the customer added after approving the clean. All of it is the cleaner's. */
export const tipOf = (j: Pick<Job, "tip_amount">) => num(j.tip_amount ?? 0);
/** What the cleaner earned on a job: the payout plus any tip. */
export const earnedOf = (j: Pick<Job, "crew_payout" | "tip_amount">) => Math.round((payoutOf(j) + tipOf(j)) * 100) / 100;

const nOrNull = (v: unknown) => (v == null ? null : num(v));

/** Normalize numeric columns that PostgREST may send as strings. */
export function normalizeJob(j: Job): Job {
  return {
    ...j,
    estimated_price: num(j.estimated_price),
    estimated_duration_mins: num(j.estimated_duration_mins),
    crew_payout: num(j.crew_payout),
    credits_redeemed: num(j.credits_redeemed),
    clean_subtotal: num(j.clean_subtotal),
    travel_fee: num(j.travel_fee),
    travel_fee_cleaner: num(j.travel_fee_cleaner),
    rush: !!j.rush,
    rush_fee: num(j.rush_fee),
    deposit_amount: num(j.deposit_amount),
    tip_amount: num(j.tip_amount ?? 0),
    sqft: nOrNull(j.sqft),
    bedrooms: nOrNull(j.bedrooms),
    bathrooms: nOrNull(j.bathrooms),
    labor_hours: nOrNull(j.labor_hours),
    distance_miles: nOrNull(j.distance_miles),
    flooring: Array.isArray(j.flooring) ? j.flooring : [],
    lat: nOrNull(j.lat),
    lng: nOrNull(j.lng),
  };
}

/** A row of `crew_jobs_page` (0.8.1): the job without its `quote`, plus what the card needs. */
export type CrewPagedJob = Job & { sort_at: string | null; room_count: number | null; customer_name: string | null };

export function pagedCrewJob(r: Record<string, unknown>): CrewPagedJob {
  return {
    ...normalizeJob({ quote: null, ...r } as unknown as Job),
    sort_at: typeof r.sort_at === "string" ? r.sort_at : null,
    room_count: r.room_count == null ? null : num(r.room_count),
    customer_name: typeof r.customer_name === "string" && r.customer_name ? r.customer_name : null,
  };
}

export function normalizeRoom(r: JobRoom): JobRoom {
  return {
    ...r,
    checkpoints: Array.isArray(r.checkpoints) ? r.checkpoints.map((c) => ({ label: String(c.label), done: !!c.done })) : [],
    flagged: !!r.flagged,
    room_type: r.room_type ?? "other",
  };
}

export async function fetchNames(ids: string[]): Promise<NameMap> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return {};
  // people_names only returns people who share a job with the caller. If it fails (or isn't
  // migrated yet) callers fall back to a generic label instead of breaking the page.
  const { data, error } = await supabase().rpc("people_names", { p_ids: uniq });
  const out: NameMap = {};
  if (error || !Array.isArray(data)) return out;
  for (const p of data as Pick<Profile, "id" | "full_name">[]) if (p?.id && p.full_name) out[p.id] = p.full_name;
  return out;
}

/** Rooms for many jobs, grouped by job id, in sort_order. */
export async function fetchRoomsByJob(jobIds: string[]): Promise<Record<string, JobRoom[]>> {
  if (!jobIds.length) return {};
  const { data, error } = await supabase()
    .from("job_rooms")
    .select("*")
    .in("job_id", jobIds)
    .order("sort_order", { ascending: true });
  if (error) throw error;
  const out: Record<string, JobRoom[]> = {};
  for (const r of (data ?? []) as JobRoom[]) (out[r.job_id] ??= []).push(normalizeRoom(r));
  return out;
}

/** Guided detail shots for one job, grouped by room id. */
export async function fetchPhotosByRoom(jobId: string): Promise<Record<string, JobPhoto[]>> {
  const { data, error } = await supabase()
    .from("job_photos")
    .select("*")
    .eq("job_id", jobId)
    .order("created_at", { ascending: true });
  if (error) throw error;
  const out: Record<string, JobPhoto[]> = {};
  for (const p of (data ?? []) as JobPhoto[]) (out[p.room_id] ??= []).push(p);
  return out;
}

/** Elapsed minutes between two ISO timestamps (null if either is missing). */
export function minsBetween(a?: string | null, b?: string | null) {
  if (!a || !b) return null;
  return Math.max(0, (new Date(b).getTime() - new Date(a).getTime()) / 60000);
}

/** When a completed job's payout counts as earned (approval time, else completion/submission). */
export const earnedAt = (j: Pick<Job, "approved_at" | "completed_at" | "submitted_at">) =>
  j.approved_at ?? j.completed_at ?? j.submitted_at ?? null;

export function isToday(iso: string | null | undefined, now = new Date()) {
  if (!iso) return false;
  const d = new Date(iso);
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

/** "3h 12m left" style countdown (null once passed). */
export function timeLeft(iso: string | null | undefined, now = Date.now()) {
  if (!iso) return null;
  const ms = new Date(iso).getTime() - now;
  if (ms <= 0) return null;
  const mins = Math.ceil(ms / 60000);
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return h ? `${h}h ${m}m` : `${m}m`;
}

export const checkpointsDone = (cps: Checkpoint[]) => cps.filter((c) => c.done).length;

/** "2 bd · 1.5 ba" */
export function bedBath(j: Pick<Job, "bedrooms" | "bathrooms">) {
  const parts: string[] = [];
  if (j.bedrooms != null) parts.push(`${j.bedrooms} bd`);
  if (j.bathrooms != null) parts.push(`${j.bathrooms} ba`);
  return parts.join(" · ");
}

export const sqftLabel = (n: number | null | undefined) => (n ? `${n.toLocaleString("en-US")} sq ft` : null);

export const hoursLabel = (h: number | null | undefined) =>
  h == null ? null : `${h % 1 ? h.toFixed(1) : h} labor hr${h === 1 ? "" : "s"}`;
