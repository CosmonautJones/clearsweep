// Tips, ratings and "on my way" (0.8): the rules the screens show, matching migration 22. Pure.
import type { Job } from "@/lib/types";

const DAY = 24 * 60 * 60 * 1000;
/** A tip can be added this long after the clean is approved (`tip_job`). */
export const TIP_DAYS = 14;
/** A clean can be rated this long after approval (`rate_job`), and a rating changed this long after it was first given. */
export const RATE_DAYS = 30;
export const RERATE_DAYS = 14;
/** Tip presets, as a share of the clean's price. */
export const TIP_PERCENTS = [15, 20, 25] as const;
/** "On my way" opens this long before the arrival window and closes this long after it starts (`crew_on_the_way`). */
export const ON_THE_WAY_BEFORE_HOURS = 3;
export const ON_THE_WAY_AFTER_HOURS = 3;

const within = (from: string | null | undefined, days: number, now: Date) => {
  const t = from ? new Date(from).getTime() : NaN;
  return Number.isFinite(t) && now.getTime() - t <= days * DAY;
};

/** The largest tip `tip_job` accepts: the clean's price, at least $100, at most $500. */
export const maxTip = (price: number) => Math.min(500, Math.max(100, Math.round((Number(price) || 0) * 100) / 100));

/** Whole-dollar preset tips for a price; none under $1. */
export function tipPresets(price: number): { percent: number; amount: number }[] {
  const p = Number(price) || 0;
  return TIP_PERCENTS.map((percent) => ({ percent, amount: Math.max(1, Math.round((p * percent) / 100)) }))
    .map((t) => ({ ...t, amount: Math.min(t.amount, maxTip(p)) }));
}

/** Parses what the customer typed as a tip: dollars, up to cents, within the limits. */
export function parseTip(input: string, price: number): { amount: number } | { error: string } {
  const s = input.trim().replace(/^\$/, "");
  if (!/^\d{1,4}(\.\d{1,2})?$/.test(s)) return { error: "Enter an amount in dollars" };
  const amount = Number(s);
  const max = maxTip(price);
  if (amount < 1 || amount > max) return { error: `A tip must be between $1 and $${max.toFixed(2)}` };
  return { amount };
}

type TipJob = Pick<Job, "status" | "crew_id" | "completed_at" | "tip_amount">;
/** Show the tip card: a completed clean with a cleaner, within the window, not yet tipped. */
export function canTip(job: TipJob, now = new Date()): boolean {
  return job.status === "completed" && !!job.crew_id && Number(job.tip_amount ?? 0) <= 0 && within(job.completed_at, TIP_DAYS, now);
}

/** Show the rating card: a completed clean with a cleaner, and either not rated yet or still changeable. */
export function canRate(job: Pick<Job, "status" | "crew_id" | "completed_at">, ratedAt: string | null, now = new Date()): boolean {
  if (job.status !== "completed" || !job.crew_id || !within(job.completed_at, RATE_DAYS, now)) return false;
  return !ratedAt || within(ratedAt, RERATE_DAYS, now);
}

/** "Remy" from "Remy Cleaner · Spotless Co". */
export const firstName = (name: string | null | undefined) => (name ?? "").split(" · ")[0].trim().split(/\s+/)[0] || "your cleaner";

/** The cleaner may say they're on the way: an accepted clean, from 3 h before its window to 3 h after it starts. */
export function canSayOnTheWay(job: Pick<Job, "status" | "scheduled_window">, now = new Date()): boolean {
  if (job.status !== "accepted") return false;
  const start = new Date(job.scheduled_window).getTime();
  if (!Number.isFinite(start)) return false;
  return now.getTime() >= start - ON_THE_WAY_BEFORE_HOURS * 3600_000 && now.getTime() <= start + ON_THE_WAY_AFTER_HOURS * 3600_000;
}

/** What the customer sees once the cleaner is on the way: null when they aren't (or the clean has started). */
export function onTheWayLine(job: Pick<Job, "status" | "on_the_way_at" | "eta_at">, crewName: string | null, now = new Date()): string | null {
  if (job.status !== "accepted" || !job.on_the_way_at) return null;
  const who = firstName(crewName);
  const name = who === "your cleaner" ? "Your cleaner" : who;
  const eta = job.eta_at ? new Date(job.eta_at) : null;
  if (!eta || !Number.isFinite(eta.getTime())) return `${name} is on the way.`;
  if (eta.getTime() <= now.getTime()) return `${name} should be arriving now.`;
  return `${name} is on the way, arriving about ${eta.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}.`;
}

/** Average of 1–5 star ratings to one decimal, or null with none. */
export const averageStars = (ratings: number[]) =>
  ratings.length ? Math.round((ratings.reduce((a, r) => a + r, 0) / ratings.length) * 10) / 10 : null;

export interface LowRating {
  jobId: string;
  customerId: string | null;
  crewId: string | null;
  rating: number;
  comment: string | null;
  createdAt: string;
}
export interface RatingsOverview {
  average: number | null;
  count: number;
  low: LowRating[];
}

/** `owner_overview().ratings`, or null on a database without ratings (before migration 22). */
export function ratingsFromOverview(raw: unknown): RatingsOverview | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const avg = r.average == null ? null : Number(r.average);
  const low = Array.isArray(r.low) ? (r.low as Record<string, unknown>[]) : [];
  return {
    average: avg != null && Number.isFinite(avg) ? Math.round(avg * 10) / 10 : null,
    count: Math.max(0, Math.trunc(Number(r.count) || 0)),
    low: low
      .filter((l) => l && typeof l.job_id === "string" && Number.isInteger(Number(l.rating)))
      .map((l) => ({
        jobId: l.job_id as string,
        customerId: typeof l.customer_id === "string" ? l.customer_id : null,
        crewId: typeof l.crew_id === "string" ? l.crew_id : null,
        rating: Number(l.rating),
        comment: typeof l.comment === "string" && l.comment.trim() ? l.comment.trim() : null,
        createdAt: typeof l.created_at === "string" ? l.created_at : "",
      })),
  };
}

/** A Google review link the owner may save: empty (no link) or one https address, under 300 characters. */
export const isReviewLink = (s: string) => {
  const v = s.trim();
  return v === "" || (v.length < 300 && /^https:\/\/[^\s]+$/i.test(v));
};
