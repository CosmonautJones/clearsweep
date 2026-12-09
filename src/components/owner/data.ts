"use client";

import { useCallback, useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { useDebouncedCallback, useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import { milesBetween } from "@/lib/geo";
import { isMissingColumn } from "@/lib/payments/mode";
import { cancelFeesFromOverview, detachedFromOverview, forfeitsFromOverview, unpaidFromJobs, unpaidFromOverview, type CancelFeeItem, type DetachedItem, type ForfeitItem, type UnpaidItem } from "@/lib/payments/receipt";
import { ratingsFromOverview, type RatingsOverview } from "@/lib/thanks";
import { num } from "@/lib/types";
import type { Condition, Flooring, Hub, Job, JobStatus, Profile, RateCard, SubscriptionPlan } from "@/lib/types";

/** How long the owner overview waits after the last job change before refetching. */
export const OVERVIEW_DEBOUNCE_MS = 1500;

// ---------- Rate card ----------
export function normalizeRateCard(r: Record<string, unknown>): RateCard {
  const f = (r.flooring_pct ?? {}) as Record<string, unknown>;
  const c = (r.condition_mult ?? {}) as Record<string, unknown>;
  const fl = ["hardwood", "vinyl", "carpet", "tile", "stone"] as Flooring[];
  const co = ["light", "moderate", "heavy"] as Condition[];
  return {
    deep_base: num(r.deep_base),
    base_sqft: num(r.base_sqft),
    base_bedrooms: num(r.base_bedrooms),
    base_bathrooms: num(r.base_bathrooms),
    per_100_sqft: num(r.per_100_sqft),
    extra_bedroom: num(r.extra_bedroom),
    extra_bathroom: num(r.extra_bathroom),
    flooring_pct: Object.fromEntries(fl.map((k) => [k, num(f[k])])) as Record<Flooring, number>,
    condition_mult: Object.fromEntries(co.map((k) => [k, num(c[k]) || 1])) as Record<Condition, number>,
    move_out_mult: num(r.move_out_mult),
    maintenance_ratio: num(r.maintenance_ratio),
    sqft_per_labor_hour: num(r.sqft_per_labor_hour),
    travel_free_miles: num(r.travel_free_miles),
    travel_per_mile: num(r.travel_per_mile),
    travel_cleaner_share: num(r.travel_cleaner_share),
    deposit_pct: num(r.deposit_pct),
    cancel_free_hours: num(r.cancel_free_hours),
    rush_hours: num(r.rush_hours),
    rush_pct: num(r.rush_pct),
    cleaner_pay_pct: num(r.cleaner_pay_pct),
    auto_approve_hours: num(r.auto_approve_hours),
    updated_at: String(r.updated_at ?? ""),
    // Only on databases with the service-area rule; the form hides the field without it.
    ...(r.max_service_miles == null ? {} : { max_service_miles: num(r.max_service_miles) }),
    // Only on databases with the booking horizon (0.7); same rule.
    ...(r.max_days_ahead == null ? {} : { max_days_ahead: num(r.max_days_ahead) }),
    // 0.8 (migration 22); same rule.
    ...(r.late_cancel_fee == null ? {} : { late_cancel_fee: num(r.late_cancel_fee) }),
    ...("review_link" in r ? { review_link: typeof r.review_link === "string" && r.review_link.trim() ? r.review_link.trim() : null } : {}),
    updated_by: typeof r.updated_by === "string" ? r.updated_by : null,
  };
}

/** The single rate_card row, live. */
export function useRateCard() {
  const [rate, setRate] = useState<RateCard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const { data, error: e } = await supabase().from("rate_card").select("*").limit(1).maybeSingle();
    if (e) setError(errMsg(e));
    else if (!data) setError("No rate card found");
    else {
      setError(null);
      setRate(normalizeRateCard(data as Record<string, unknown>));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useRealtime([{ table: "rate_card" }], () => load(), [load]);
  return { rate, error, reload: load, loading: !rate && !error };
}

// ---------- Hubs ----------
export function useHubs() {
  const [hubs, setHubs] = useState<Hub[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const { data, error: e } = await supabase().from("hubs").select("*").order("created_at", { ascending: true });
    if (e) setError(errMsg(e));
    else {
      setError(null);
      setHubs(
        ((data as Hub[]) ?? []).map((h) => ({
          ...h,
          lat: num(h.lat),
          lng: num(h.lng),
          free_radius_miles: h.free_radius_miles == null ? null : num(h.free_radius_miles),
        })),
      );
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useRealtime([{ table: "hubs" }], () => load(), [load]);
  return { hubs, error, reload: load, loading: !hubs && !error };
}

/** Free radius for a hub: its own override, else the rate-card default. */
export const hubRadius = (h: Hub | null | undefined, rate: RateCard | null) =>
  h?.free_radius_miles ?? rate?.travel_free_miles ?? 10;

// ---------- Subscription plans ----------
export function usePlans() {
  const [plans, setPlans] = useState<SubscriptionPlan[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    supabase()
      .from("subscription_plans")
      .select("*")
      .order("sort", { ascending: true })
      .then(({ data, error: e }) => {
        if (e) setError(errMsg(e));
        else
          setPlans(
            ((data as SubscriptionPlan[]) ?? []).map((p) => ({
              ...p,
              maintenance_discount: num(p.maintenance_discount),
              rush_discount: num(p.rush_discount),
              deep_credits_per_year: num(p.deep_credits_per_year),
              visits_per_month: num(p.visits_per_month),
              perks: p.perks ?? [],
            })),
          );
      });
  }, []);
  return { plans, error };
}

// ---------- Overview ----------
export interface DemandPoint {
  lat: number;
  lng: number;
  value: number;
  status: JobStatus;
  distance: number | null;
}
export interface Overview {
  by_status: Partial<Record<JobStatus, number>>;
  revenue_completed: number;
  cleaner_payouts: number;
  travel_fees: number;
  deposits_held: number;
  pipeline_value: number;
  subscribers: number;
  new_clients_pending_baseline: number;
  avg_distance_miles: number | null;
  outside_free_radius: number;
  demand: DemandPoint[];
  /** Balances / visit deposits Stripe hasn't collected. Null on databases that don't report them (before phase 3). */
  unpaid: UnpaidItem[] | null;
  /** Owed on cleans that no longer exist (deleted accounts): can only be written off. */
  detached: DetachedItem[];
  /** Cancellation fees that could not be collected (last 60 days). Information only. */
  forfeits: ForfeitItem[];
  /** Late-cancellation fees to retry or waive (0.8); empty before migration 22. */
  cancelFees: CancelFeeItem[];
  /** Tips received in the last 30 days (0.8); null before migration 22. */
  tips30d: number | null;
  /** Ratings of the last 90 days and the low ones of the last 30 (0.8); null before migration 22. */
  ratings: RatingsOverview | null;
}

function normalizeOverview(r: Record<string, unknown>): Overview {
  const bs = (r.by_status ?? {}) as Record<string, unknown>;
  return {
    by_status: Object.fromEntries(Object.entries(bs).map(([k, v]) => [k, num(v)])) as Overview["by_status"],
    revenue_completed: num(r.revenue_completed),
    cleaner_payouts: num(r.cleaner_payouts),
    travel_fees: num(r.travel_fees),
    deposits_held: num(r.deposits_held),
    pipeline_value: num(r.pipeline_value),
    subscribers: num(r.subscribers),
    new_clients_pending_baseline: num(r.new_clients_pending_baseline),
    avg_distance_miles: r.avg_distance_miles == null ? null : num(r.avg_distance_miles),
    outside_free_radius: num(r.outside_free_radius),
    unpaid: unpaidFromOverview(r.unpaid),
    detached: detachedFromOverview(r.unpaid_detached),
    forfeits: forfeitsFromOverview(r.uncollected_forfeits),
    cancelFees: cancelFeesFromOverview(r.cancel_fees),
    tips30d: r.tips_30d == null ? null : num(r.tips_30d),
    ratings: ratingsFromOverview(r.ratings),
    demand: (((r.demand as unknown[]) ?? []) as Record<string, unknown>[])
      .map((d) => ({
        lat: num(d.lat),
        lng: num(d.lng),
        value: num(d.value),
        status: d.status as JobStatus,
        distance: d.distance == null ? null : num(d.distance),
      }))
      .filter((d) => d.lat && d.lng),
  };
}

/** rpc('owner_overview'), live on jobs / profiles changes. */
export function useOverview() {
  const [data, setData] = useState<Overview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const { data: d, error: e } = await supabase().rpc("owner_overview");
    if (e) setError(errMsg(e));
    else {
      setError(null);
      setData(normalizeOverview((d ?? {}) as Record<string, unknown>));
    }
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  // A burst of job changes (a recurring run, Fast-Verify) becomes one refetch of the overview, not one each.
  const loadSoon = useDebouncedCallback(() => void load(), OVERVIEW_DEBOUNCE_MS);
  useRealtime([{ table: "jobs" }, { table: "profiles" }], loadSoon, [loadSoon]);
  return { data, error, reload: load, loading: !data && !error };
}

/**
 * Unpaid balances for the overview, with the customers' names. Uses what `owner_overview` reported;
 * on a database whose overview doesn't, reads `jobs.balance_status` itself. `null` = this database
 * has no such column (before the payments migration): show nothing.
 */
export function useUnpaid(reported: UnpaidItem[] | null | undefined, alsoNamed: (string | null)[] = []) {
  const [fromJobs, setFromJobs] = useState<UnpaidItem[] | null | undefined>(undefined);
  const [names, setNames] = useState<Record<string, string>>({});
  const needJobs = reported === null;
  const load = useCallback(async () => {
    if (!needJobs) return;
    const { data, error } = await supabase()
      .from("jobs")
      .select("id, customer_id, estimated_price, deposit_amount, balance_status, deposit_status")
      .or("balance_status.in.(due,failed,checking),deposit_status.in.(due,failed,checking)");
    if (error) return setFromJobs(isMissingColumn(error) ? null : []);
    setFromJobs(unpaidFromJobs((data as Job[]) ?? []));
  }, [needJobs]);
  useEffect(() => {
    void load();
  }, [load]);
  const loadSoon = useDebouncedCallback(() => void load(), OVERVIEW_DEBOUNCE_MS);
  useRealtime(needJobs ? [{ table: "jobs" }] : [], loadSoon, [needJobs, loadSoon]);

  const items = reported === undefined ? undefined : (reported ?? fromJobs);
  const ids = [...new Set([...(items ?? []).map((i) => i.customerId), ...alsoNamed].filter(Boolean) as string[])].sort().join(",");
  useEffect(() => {
    if (!ids) return;
    let alive = true;
    supabase()
      .from("profiles")
      .select("id, full_name")
      .in("id", ids.split(","))
      .then(({ data }) => alive && setNames(Object.fromEntries(((data as { id: string; full_name: string }[]) ?? []).map((p) => [p.id, p.full_name]))));
    return () => {
      alive = false;
    };
  }, [ids]);
  return { items, names };
}

/**
 * Whether a job's failed charge has an unknown outcome (only `owner_overview().unpaid` says so).
 * `undefined` while asking; `false` on databases that don't report it.
 */
export function useOutcomeUnknown(jobId: string, enabled: boolean, version = 0): boolean | undefined {
  const [state, setState] = useState<{ key: string; value: boolean } | null>(null);
  const key = `${jobId}:${version}`;
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    supabase()
      .rpc("owner_overview")
      .then(
        ({ data }) => {
          const list = unpaidFromOverview((data as Record<string, unknown> | null)?.unpaid) ?? [];
          if (alive) setState({ key, value: list.some((i) => i.jobId === jobId && i.outcomeUnknown) });
        },
        () => alive && setState({ key, value: false }),
      );
    return () => {
      alive = false;
    };
  }, [jobId, enabled, key]);
  if (!enabled) return false;
  return state?.key === key ? state.value : undefined;
}

// ---------- All jobs (owner reads every row via RLS) ----------
export function normalizeJob(j: Job): Job {
  return {
    ...j,
    estimated_price: num(j.estimated_price),
    estimated_duration_mins: num(j.estimated_duration_mins),
    crew_payout: num(j.crew_payout),
    clean_subtotal: num(j.clean_subtotal),
    travel_fee: num(j.travel_fee),
    travel_fee_cleaner: num(j.travel_fee_cleaner),
    rush_fee: num(j.rush_fee),
    deposit_amount: num(j.deposit_amount),
    distance_miles: j.distance_miles == null ? null : num(j.distance_miles),
    lat: j.lat == null ? null : num(j.lat),
    lng: j.lng == null ? null : num(j.lng),
    flooring: j.flooring ?? [],
  };
}

export function useAllJobs() {
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [people, setPeople] = useState<Record<string, Pick<Profile, "id" | "full_name" | "subscription_plan">>>({});
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    const sb = supabase();
    const { data, error: e } = await sb.from("jobs").select("*").order("scheduled_window", { ascending: false });
    if (e) {
      setError(errMsg(e));
      return;
    }
    const rows = ((data as Job[]) ?? []).map(normalizeJob);
    const ids = [...new Set(rows.flatMap((j) => [j.customer_id, j.crew_id]).filter(Boolean) as string[])];
    if (ids.length) {
      const { data: ps } = await sb.from("profiles").select("id, full_name, subscription_plan").in("id", ids);
      setPeople(Object.fromEntries(((ps as Profile[]) ?? []).map((p) => [p.id, p])));
    }
    setError(null);
    setJobs(rows);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useRealtime([{ table: "jobs" }], () => load(), [load]);
  return { jobs, people, error, reload: load, loading: !jobs && !error };
}

// ---------- "Where to open the next hub" ----------
// Small gazetteer of towns around the Ypsilanti hub so the insight can name a place without a paid geocoder.
const TOWNS: { name: string; lat: number; lng: number }[] = [
  { name: "Ypsilanti", lat: 42.2411, lng: -83.613 },
  { name: "Ann Arbor", lat: 42.2808, lng: -83.743 },
  { name: "Brighton", lat: 42.5295, lng: -83.7802 },
  { name: "Howell", lat: 42.6073, lng: -83.9294 },
  { name: "South Lyon", lat: 42.4606, lng: -83.6516 },
  { name: "Novi", lat: 42.4806, lng: -83.4755 },
  { name: "Plymouth", lat: 42.3714, lng: -83.4702 },
  { name: "Canton", lat: 42.3087, lng: -83.4822 },
  { name: "Saline", lat: 42.1667, lng: -83.7816 },
  { name: "Chelsea", lat: 42.3181, lng: -84.0205 },
  { name: "Dexter", lat: 42.3384, lng: -83.8885 },
  { name: "Belleville", lat: 42.2048, lng: -83.4852 },
  { name: "Milan", lat: 42.0853, lng: -83.6824 },
  { name: "Pinckney", lat: 42.457, lng: -83.9466 },
  { name: "Whitmore Lake", lat: 42.4395, lng: -83.7452 },
  { name: "Livonia", lat: 42.3684, lng: -83.3527 },
  { name: "Westland", lat: 42.3242, lng: -83.4002 },
  { name: "Romulus", lat: 42.2223, lng: -83.3966 },
  { name: "Tecumseh", lat: 42.0039, lng: -83.945 },
  { name: "Detroit", lat: 42.3314, lng: -83.0458 },
];

export function placeName(lat: number, lng: number) {
  let best: { name: string; d: number } | null = null;
  for (const t of TOWNS) {
    const d = milesBetween(lat, lng, t.lat, t.lng);
    if (!best || d < best.d) best = { name: t.name, d };
  }
  return best && best.d < 8 ? best.name : `${lat.toFixed(2)}, ${lng.toFixed(2)}`;
}

export interface HubInsight {
  count: number;
  avgMiles: number;
  center: [number, number];
  place: string;
  /** Travel fees those jobs pay today (rate-card estimate). */
  feesNow: number;
  /** Travel fees left if a hub opened at the cluster centre. */
  feesAfter: number;
  saved: number;
  value: number;
}

/**
 * Cluster demand points outside every active hub's free radius (greedy: the point with the most
 * neighbours within `clusterMiles` wins), then estimate how much travel a hub at its centre would remove.
 */
export function nextHubInsight(
  demand: DemandPoint[],
  hubs: Hub[],
  rate: RateCard | null,
  clusterMiles = 8,
): HubInsight | null {
  const active = hubs.filter((h) => h.active);
  if (!active.length) return null;
  const perMile = rate?.travel_per_mile ?? 2;
  const nearest = (lat: number, lng: number) => {
    let best = { miles: Infinity, radius: 10 };
    for (const h of active) {
      const miles = milesBetween(h.lat, h.lng, lat, lng);
      if (miles < best.miles) best = { miles, radius: hubRadius(h, rate) };
    }
    return best;
  };
  const outside = demand
    .map((d) => ({ ...d, ...nearest(d.lat, d.lng) }))
    .filter((d) => d.miles > d.radius);
  if (!outside.length) return null;

  let group: typeof outside = [];
  for (const p of outside) {
    const g = outside.filter((q) => milesBetween(p.lat, p.lng, q.lat, q.lng) <= clusterMiles);
    if (g.length > group.length) group = g;
  }
  const lat = group.reduce((s, p) => s + p.lat, 0) / group.length;
  const lng = group.reduce((s, p) => s + p.lng, 0) / group.length;
  const freeNew = rate?.travel_free_miles ?? 10;
  const feesNow = group.reduce((s, p) => s + Math.max(0, p.miles - p.radius) * perMile, 0);
  const feesAfter = group.reduce((s, p) => {
    const fromNew = milesBetween(lat, lng, p.lat, p.lng);
    return s + Math.min(Math.max(0, fromNew - freeNew) * perMile, Math.max(0, p.miles - p.radius) * perMile);
  }, 0);
  const r2 = (n: number) => Math.round(n * 100) / 100;
  return {
    count: group.length,
    avgMiles: Math.round((group.reduce((s, p) => s + p.miles, 0) / group.length) * 10) / 10,
    center: [lat, lng],
    place: placeName(lat, lng),
    feesNow: r2(feesNow),
    feesAfter: r2(feesAfter),
    saved: r2(feesNow - feesAfter),
    value: r2(group.reduce((s, p) => s + p.value, 0)),
  };
}
