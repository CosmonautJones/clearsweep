// Hand-written types mirroring supabase/migrations. Keep in sync with the schema.

export type Role = "customer" | "crew" | "owner";
export type JobStatus =
  | "open"
  | "accepted"
  | "in_progress"
  | "scope_adjustment_pending"
  | "pending_review"
  | "touch_up"
  | "completed"
  | "cancelled";
export type BookingType =
  | "baseline_deep" // every new client's first clean (deep or move-out); sets the photo baseline
  | "one_time" // any tier, after the baseline is set
  | "subscription_maintenance" // plan member's recurring clean (standard tier, plan discount)
  | "credit_deep"; // deep clean paid with a plan deep-clean credit
export type Condition = "light" | "moderate" | "heavy";
export type Flooring = "hardwood" | "vinyl" | "carpet" | "tile" | "stone";
export type RoomType = "kitchen" | "bathroom" | "bedroom" | "living" | "other";
export type PlanId = "essential" | "plus" | "premium";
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
  subscription_plan: PlanId | null;
  home_sqft: number | null;
  home_bedrooms: number | null;
  home_bathrooms: number | null;
  home_flooring: Flooring[];
  online: boolean;
  /** Contact number, E.164 for US numbers (`+17345550123`). */
  phone?: string | null;
  /** Crew only: false once the owner pauses their access. Absent before the pilot migration. */
  crew_active?: boolean;
  /** Email updates for bookings. Absent before the phase 2 migration (treated as on). */
  notify_email?: boolean;
  /** Push alerts on subscribed devices. Absent before the phase 2 migration (treated as on). */
  notify_push?: boolean;
  /** Recurring visits (phase 2). All three are absent until the operations migration is applied. */
  /** Preferred weekday, 0 = Sunday … 6 = Saturday; null until the member picks one. */
  visit_weekday?: number | null;
  /** Preferred arrival window: morning | midday | afternoon | evening. */
  visit_window?: string | null;
  recurring_paused?: boolean;
  /** Saved card (phase 3, Stripe mode). Absent before the payments migration or when no card is on file. */
  card_brand?: string | null;
  card_last4?: string | null;
  /** When the customer agreed to later charges on the saved card. */
  card_consent_at?: string | null;
  /** 0.8 texts: a US mobile number (+1…), when they agreed to texts, and when they replied STOP. */
  sms_phone?: string | null;
  sms_consent_at?: string | null;
  sms_opted_out_at?: string | null;
  /** v1.0: loyalty visit progress toward next deep-clean credit (1 credit per 12 visits), saved defaults, crew availability. */
  plan_visits_completed?: number;
  default_entry_notes?: string | null;
  default_layout_notes?: string | null;
  crew_availability?: Record<string, boolean> | null;
}

/** A row of `notifications` as the signed-in user reads it (the bell). */
export interface AppNotification {
  id: string;
  job_id: string | null;
  kind: string;
  title: string;
  body: string;
  created_at: string;
  read_at: string | null;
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
  /** True on Crew Radar open-job previews where exact street address is hidden until accept. */
  address_redacted?: boolean;
  lat: number | null;
  lng: number | null;
  accepted_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  hub_id: string | null;
  distance_miles: number | null;
  clean_subtotal: number;
  travel_fee: number;
  travel_fee_cleaner: number;
  rush: boolean;
  rush_fee: number;
  deposit_amount: number;
  sqft: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  flooring: Flooring[];
  condition: Condition | null;
  labor_hours: number | null;
  plan_id: PlanId | null;
  quote: Quote | null;
  cancelled_at: string | null;
  cancel_reason: string | null;
  submitted_at: string | null;
  approved_at: string | null;
  auto_approve_at: string | null;
  /** True for visits created by the recurring-visit scheduler. Absent before the operations migration. */
  auto_generated?: boolean;
  /** Stripe mode: null | 'due' | 'paid' | 'failed' | 'checking'. Absent before the payments migration. */
  balance_status?: string | null;
  /** How this job is paid: 'simulated' | 'stripe' (recorded at booking). Absent before the payments migration. */
  payments_mode?: string | null;
  /** Same, for the deposit of an auto-scheduled plan visit. */
  deposit_status?: string | null;
  /** 0.8: the late-cancellation fee agreed at booking. Null on cleans booked before the fee existed. */
  late_cancel_fee?: number | null;
  /** 0.8: tips paid on this clean (they all go to the cleaner). */
  tip_amount?: number | null;
  /** 0.8: when the cleaner said they were on their way, and the arrival time they gave. */
  on_the_way_at?: string | null;
  eta_at?: string | null;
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
  room_type: RoomType;
  checkpoints: Checkpoint[];
  /** Customer flagged this room for a touch-up during the walk-through. */
  flagged: boolean;
  flag_note: string | null;
}

export interface Checkpoint {
  label: string;
  done: boolean;
}

/** Guided detail shots (job_photos table). */
export interface JobPhoto {
  id: string;
  job_id: string;
  room_id: string;
  stage: "customer" | "before" | "after";
  checkpoint: string | null;
  url: string;
  created_by: string | null;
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
  /** deposit (50% at booking) → balance (on walk-through approval). refund/forfeit on cancellation. */
  kind: "authorization" | "deposit" | "adjustment" | "balance" | "capture" | "refund" | "forfeit" | "tip" | "cancel_fee";
  method_label: string;
  created_at: string;
  /** Absent before the payments migration: treat as `succeeded`. */
  status?: "pending" | "succeeded" | "failed" | "refunded" | "cancelled";
  /** Why a failed charge failed, in the card network's words. */
  failure_message?: string | null;
  attempts?: number;
  updated_at?: string;
}

/** Room payload sent to the book_clean RPC (p_rooms). */
export interface RoomDraft {
  room_name: string;
  room_type: RoomType;
  customer_note: string;
  /** Required overview shot. */
  customer_photo_url: string | null;
  /** Optional guided detail shots, one per checkpoint. */
  detail_photos?: { checkpoint: string; url: string }[];
}

/** Returned by quote_job / stored on jobs.quote. All money in dollars. */
export interface Quote {
  booking_type: BookingType;
  tier: ServiceTier;
  lines: { label: string; amount: number; muted?: boolean }[];
  deep_rate: number;
  clean_subtotal: number;
  full_value: number;
  discount: number;
  distance_miles: number | null;
  hub_id: string | null;
  hub_name: string | null;
  free_radius_miles: number | null;
  travel_fee: number;
  travel_fee_cleaner: number;
  travel_fee_business: number;
  rush: boolean;
  rush_fee: number;
  total: number;
  deposit: number;
  balance: number;
  deposit_pct: number;
  labor_hours: number;
  crew_payout: number;
  business_take: number;
  plan_id: PlanId | null;
  cancel_free_hours: number;
  rush_hours: number;
  /** False when the address is beyond the service area. Absent on databases without the rule: treat as true. */
  serviceable?: boolean;
  max_service_miles?: number;
  /** 0.8: the least a late cancellation costs (the kept deposit counts toward it). Absent before migration 22. */
  late_cancel_fee?: number;
}

export interface RateCard {
  deep_base: number;
  base_sqft: number;
  base_bedrooms: number;
  base_bathrooms: number;
  per_100_sqft: number;
  extra_bedroom: number;
  extra_bathroom: number;
  flooring_pct: Record<Flooring, number>;
  condition_mult: Record<Condition, number>;
  move_out_mult: number;
  maintenance_ratio: number;
  sqft_per_labor_hour: number;
  travel_free_miles: number;
  travel_per_mile: number;
  travel_cleaner_share: number;
  deposit_pct: number;
  cancel_free_hours: number;
  rush_hours: number;
  rush_pct: number;
  cleaner_pay_pct: number;
  auto_approve_hours: number;
  updated_at: string;
  /** Farthest a home may be from the nearest active hub. Absent until the pilot migration is applied. */
  max_service_miles?: number;
  /** How many days ahead a clean can be booked (14..365). Absent until the 0.7 migration is applied. */
  max_days_ahead?: number;
  /** 0.8: fee for cancelling inside the free-cancellation window (counts the kept deposit). Absent before migration 22. */
  late_cancel_fee?: number;
  /** 0.8: the owner's Google review link, offered to customers after they rate a clean. Absent before migration 22. */
  review_link?: string | null;
  /** Who last saved the rates; null until the owner has saved them once (go-live and resets clear it). */
  updated_by?: string | null;
}

export interface Hub {
  id: string;
  name: string;
  operator: string;
  address: string;
  lat: number;
  lng: number;
  free_radius_miles: number | null;
  active: boolean;
}

export interface SubscriptionPlan {
  id: PlanId;
  label: string;
  cadence: string;
  visits_per_month: number;
  maintenance_discount: number;
  deep_credits_per_year: number;
  rush_discount: number;
  perks: string[];
  sort: number;
  /** Days between recurring visits. Absent before the operations migration. */
  cadence_days?: number;
}

/** Returned by submit_job (crew finished → awaiting customer walk-through). */
export interface SubmitSummary {
  job_id: string;
  payout: number;
  price: number;
  duration_mins: number;
  auto_approve_at: string;
  touch_up: boolean;
}

/** Returned by review_job(approve=true) / finalize. */
export interface FinalizeSummary {
  job_id: string;
  balance_charged: number;
  baseline_locked: boolean;
  plan_activated: PlanId | null;
  credits_added: number;
}

/** Postgres numeric columns arrive as strings; normalize. */
export function num(v: unknown): number {
  const n = typeof v === "string" ? parseFloat(v) : (v as number);
  return Number.isFinite(n) ? n : 0;
}

/** Entry instructions for a job (job_access table): readable by its customer, assigned crew and the owner only. */
export interface JobAccess {
  job_id: string;
  notes: string;
  updated_at: string;
}

/** Row of `job_people(p_job_id)`: the job's customer and assigned crew. */
export interface JobPerson {
  id: string;
  full_name: string;
  role: Role;
}

/**
 * `crew_invite_info(p_token)` (trimmed in 1.9.0). A signed-out visitor gets only a first name and a
 * hint of the address; `email` is filled only when the signed-in account is the invited one.
 */
export interface CrewInviteInfo {
  valid: boolean;
  first_name: string | null;
  /** e.g. `p•••@example.com`. */
  email_hint: string | null;
  /** Null when signed out; otherwise whether the signed-in account is the invited one. */
  email_matches: boolean | null;
  email: string | null;
}

/** `invite_crew(p_email, p_full_name)` — the only time the token is returned. */
export interface CrewInviteCreated {
  id: string;
  token: string;
  email: string;
  expires_at: string;
}

/** The owner's checklist for one cleaner (`list_crew().members[].vetting`). */
export interface CrewVetting {
  id_checked: boolean;
  background_checked: boolean;
  insured: boolean;
  note: string | null;
  checked_at: string | null;
  /** ID and background both on file: what the "require checks" switch tests. */
  cleared: boolean;
}

/** What a customer may see about their cleaner's checks (`job_cleaner_badges`): never the note. */
export interface CleanerBadges {
  id_checked: boolean;
  background_checked: boolean;
  insured: boolean;
  checked_at: string | null;
}

export interface CrewMember {
  id: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  crew_active: boolean;
  online: boolean;
  jobs_completed: number;
  /** Absent on a database without cleaner vetting: the screen then hides the checklist. */
  vetting?: CrewVetting;
}

export interface CrewInvite {
  id: string;
  email: string;
  full_name: string | null;
  created_at: string;
  expires_at: string;
  /** When the invite email was last sent; null or absent when it never was. */
  emailed_at?: string | null;
}

/** `list_crew()`. */
export interface CrewList {
  members: CrewMember[];
  invites: CrewInvite[];
  /** The "require checks" switch. Absent on a database without cleaner vetting. */
  require_vetting?: boolean;
}

/** Row of `list_assignable_crew()`: active cleaners the owner can assign a job to. */
export interface AssignableCrew {
  id: string;
  full_name: string;
  online: boolean;
  active_jobs: number;
}

/** `owner_cancel_job(p_job_id, p_refund, p_reason)`. */
export interface OwnerCancelResult {
  refunded: boolean;
  deposit: number;
}
