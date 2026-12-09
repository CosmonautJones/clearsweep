import type { BookingType, JobStatus, ServiceTier } from "./types";

import { SERVICE_ZONE } from "./schedule";

export const money = (n: number) =>
  n.toLocaleString("en-US", { style: "currency", currency: "USD", minimumFractionDigits: n % 1 ? 2 : 0 });

export const duration = (mins: number) => {
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  if (!h) return `${m}m`;
  return m ? `${h}h ${m}m` : `${h}h`;
};

export function windowLabel(start: string, end?: string | null) {
  const s = new Date(start);
  const day = s.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: SERVICE_ZONE });
  const t = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: SERVICE_ZONE });
  return end ? `${day} · ${t(s)}–${t(new Date(end))} ET` : `${day} · ${t(s)} ET`;
}

export function timeAgo(iso: string) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Customer-facing status steps. touch_up maps to in_progress; scope_adjustment_pending to the step it came from. */
/** `short` labels fit the 5-column progress bar even at 320px (full label stays in the status pill). */
export const CUSTOMER_STEPS: { key: string; label: string; short: string }[] = [
  { key: "open", label: "Looking for Crew", short: "Booked" },
  { key: "accepted", label: "Crew Assigned", short: "Crew" },
  { key: "in_progress", label: "Cleaning", short: "Cleaning" },
  { key: "pending_review", label: "Walk-through", short: "Review" },
  { key: "completed", label: "Done", short: "Done" },
];

export const STATUS_LABEL: Record<JobStatus, string> = {
  open: "Looking for Crew",
  accepted: "Crew Assigned",
  in_progress: "Cleaning in Progress",
  scope_adjustment_pending: "Scope Change Pending",
  pending_review: "Ready for Walk-through",
  touch_up: "Touch-up in Progress",
  completed: "Completed",
  cancelled: "Cancelled",
};

export const BOOKING_LABEL: Record<BookingType, string> = {
  baseline_deep: "Baseline Deep Clean",
  one_time: "One-time Clean",
  subscription_maintenance: "Plan · Maintenance",
  credit_deep: "Plan · Deep-clean Credit",
};

export const CONDITION_LABEL = { light: "Light", moderate: "Moderate", heavy: "Heavy" } as const;
export const FLOORING_LABEL = { hardwood: "Hardwood", vinyl: "Vinyl / LVP", carpet: "Carpet", tile: "Tile & grout", stone: "Stone / marble" } as const;
const percent = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
export const pct = (n: number) => percent.format(n);

export const TIER_LABEL: Record<ServiceTier, string> = {
  standard: "Maintenance",
  deep: "Deep Clean",
  move_out: "Move-In/Out",
};

export function errMsg(e: unknown): string {
  if (!e) return "Something went wrong";
  if (typeof e === "string") return e;
  if (typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return "Something went wrong";
}

/** "(734) 555-0123" from "+17345550123"; anything else as it is. */
export const formatUsPhone = (e164: string | null | undefined) => {
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164 ?? "");
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : (e164 ?? "");
};
