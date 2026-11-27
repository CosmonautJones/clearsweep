import type { BookingType, JobStatus, ServiceTier } from "./types";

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
  const day = s.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  const t = (d: Date) => d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
  return end ? `${day} · ${t(s)}–${t(new Date(end))}` : `${day} · ${t(s)}`;
}

export function timeAgo(iso: string) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Customer-facing status steps (spec §4.3). */
export const CUSTOMER_STEPS: { key: string; label: string }[] = [
  { key: "open", label: "Looking for Crew" },
  { key: "accepted", label: "Crew Assigned" },
  { key: "in_progress", label: "Cleaning in Progress" },
  { key: "completed", label: "Completed" },
];

export const STATUS_LABEL: Record<JobStatus, string> = {
  open: "Looking for Crew",
  accepted: "Crew Assigned",
  in_progress: "Cleaning in Progress",
  scope_adjustment_pending: "Scope Change Pending",
  completed: "Completed",
};

export const BOOKING_LABEL: Record<BookingType, string> = {
  pay_per_clean: "Pay-Per-Clean",
  subscription_deep_baseline: "Subscription · Baseline Deep Clean",
  subscription_maintenance: "Subscription · Maintenance",
};

export const TIER_LABEL: Record<ServiceTier, string> = {
  standard: "Standard",
  deep: "Deep Clean",
  move_out: "Move-In/Out",
};

export function errMsg(e: unknown): string {
  if (!e) return "Something went wrong";
  if (typeof e === "string") return e;
  if (typeof e === "object" && "message" in e) return String((e as { message: unknown }).message);
  return "Something went wrong";
}
