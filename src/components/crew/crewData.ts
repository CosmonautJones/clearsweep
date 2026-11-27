"use client";

import { supabase } from "@/lib/supabase";
import type { Job, JobRoom, JobStatus, Profile } from "@/lib/types";
import { num } from "@/lib/types";

/** Statuses where the crew is on the hook for a job. */
export const ACTIVE_STATUSES: JobStatus[] = ["accepted", "in_progress", "scope_adjustment_pending"];
/** Statuses where the crew is on-site working. */
export const WORKING_STATUSES: JobStatus[] = ["in_progress", "scope_adjustment_pending"];

export type NameMap = Record<string, string>;

export const firstName = (full?: string | null) => (full ?? "").trim().split(/\s+/)[0] || "Customer";

/** "1020 Packard St, Ann Arbor, MI 48104" → "Ann Arbor". Falls back to the street. */
export function areaOf(address?: string | null) {
  if (!address) return "Nearby";
  const parts = address.split(",").map((s) => s.trim()).filter(Boolean);
  return parts[1] ?? parts[0];
}

export const mapsUrl = (address: string) => `https://maps.google.com/?q=${encodeURIComponent(address)}`;

export const payoutOf = (j: Pick<Job, "crew_payout">) => num(j.crew_payout);

/** Normalize numeric columns that PostgREST may send as strings. */
export function normalizeJob(j: Job): Job {
  return {
    ...j,
    estimated_price: num(j.estimated_price),
    estimated_duration_mins: num(j.estimated_duration_mins),
    crew_payout: num(j.crew_payout),
    credits_redeemed: num(j.credits_redeemed),
    lat: j.lat == null ? null : num(j.lat),
    lng: j.lng == null ? null : num(j.lng),
  };
}

export async function fetchNames(ids: string[]): Promise<NameMap> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return {};
  const { data } = await supabase().from("profiles").select("id, full_name").in("id", uniq);
  const out: NameMap = {};
  for (const p of (data ?? []) as Pick<Profile, "id" | "full_name">[]) out[p.id] = p.full_name;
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
  for (const r of (data ?? []) as JobRoom[]) (out[r.job_id] ??= []).push(r);
  return out;
}

/** Elapsed minutes between two ISO timestamps (null if either is missing). */
export function minsBetween(a?: string | null, b?: string | null) {
  if (!a || !b) return null;
  return Math.max(0, (new Date(b).getTime() - new Date(a).getTime()) / 60000);
}

/** Customer reward line shown in payout summaries. */
export function rewardLine(j: Pick<Job, "booking_type" | "credits_redeemed">, creditAwarded?: number, baselineLocked?: boolean) {
  const baseline = baselineLocked ?? j.booking_type === "subscription_deep_baseline";
  const credit = creditAwarded ?? (j.booking_type === "pay_per_clean" && num(j.credits_redeemed) === 0 ? 1 : 0);
  if (baseline) return "Customer's subscription baseline locked";
  if (credit > 0) return `Customer earned +${credit} Clean Credit`;
  if (j.booking_type === "pay_per_clean") return "Customer redeemed a free Deep Clean";
  return "Subscription maintenance clean logged";
}
