// Hand-written types mirroring supabase/migrations. Keep in sync with the schema.

export type Role = "customer" | "crew";
export type JobStatus =
  | "open"
  | "accepted"
  | "in_progress"
  | "scope_adjustment_pending"
  | "completed";
export type BookingType =
  | "pay_per_clean"
  | "subscription_deep_baseline"
  | "subscription_maintenance";
export type ServiceTier = "standard" | "deep" | "move_out";

export interface Profile {
  id: string;
  role: Role;
  full_name: string;
  address: string | null;
  lat: number | null;
  lng: number | null;
  clean_credits: number;
  subscription_status: "none" | "active";
  baseline_job_id: string | null;
  crew_radius_miles: number;
  created_at: string;
}

export interface Job {
  id: string;
  customer_id: string;
  crew_id: string | null;
  status: JobStatus;
  booking_type: BookingType;
  service_tier: ServiceTier;
  scheduled_window: string;
  scheduled_end: string | null;
  estimated_price: number;
  estimated_duration_mins: number;
  crew_payout: number;
  credits_redeemed: number;
  layout_notes: string | null;
  address: string;
  lat: number | null;
  lng: number | null;
  accepted_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobRoom {
  id: string;
  job_id: string;
  room_name: string;
  sort_order: number;
  customer_note: string | null;
  customer_photo_url: string | null;
  crew_before_photo_url: string | null;
  crew_after_photo_url: string | null;
  is_completed: boolean;
  created_at: string;
}

export interface ScopeAdjustment {
  id: string;
  job_id: string;
  proposed_price: number;
  proposed_duration_mins: number;
  reason: string;
  status: "pending" | "approved" | "rejected";
  prev_status: JobStatus;
  created_at: string;
  responded_at: string | null;
}

export interface Message {
  id: string;
  job_id: string;
  sender_id: string;
  content: string;
  created_at: string;
}

export interface Payment {
  id: string;
  job_id: string;
  customer_id: string;
  amount: number;
  kind: "authorization" | "adjustment" | "capture";
  method_label: string;
  created_at: string;
}

/** Room payload sent to the book_job RPC. */
export interface RoomDraft {
  room_name: string;
  customer_note: string;
  customer_photo_url: string | null;
}

/** Returned by the complete_job RPC. */
export interface CompletionSummary {
  job_id: string;
  payout: number;
  price: number;
  duration_mins: number;
  credit_awarded: number;
  baseline_locked: boolean;
}

/** Postgres numeric columns arrive as strings; normalize. */
export function num(v: unknown): number {
  const n = typeof v === "string" ? parseFloat(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}
