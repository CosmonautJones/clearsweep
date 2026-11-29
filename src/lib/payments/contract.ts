/**
 * Request/response shapes of the phase 3 payment routes. Types and plain constants only: this file
 * is safe to import from client components (no server imports, no secrets).
 *
 * Every route: `POST`, JSON body (≤ 200 KB), `Authorization: Bearer <supabase access token>`
 * (except the webhook and the task runner, which the browser never calls), `Cache-Control: no-store`.
 * Every non-2xx answer is a `PaymentsError`.
 */
import type { BookingType, Condition, Flooring, PlanId, Quote, RoomDraft, ServiceTier } from "@/lib/types";

/** Paths, so client and server cannot drift. */
export const PAYMENT_ROUTES = {
  checkoutStart: "/api/checkout/start",
  checkoutComplete: "/api/checkout/complete",
  card: "/api/payments/card",
  retry: "/api/payments/retry",
} as const;

/**
 * Machine-readable reasons. `CS…` codes are the database's own (same meaning as on `confirm_clean`).
 * - `unauthorized` 401 — missing/expired session.
 * - `not_configured` 503 — the server is missing its keys ("Online booking is being set up").
 * - `invalid_request` 400 — malformed body.
 * - `consent_required` 400 — `consent` was not `true`.
 * - `location_invalid` 400 — location token missing, forged or expired: pick the address again.
 * - `not_found` 404 — no such checkout / job for this user.
 * - `payment_incomplete` 409 — the intent has not been paid (needs a card, 3-D Secure not finished, cancelled).
 * - `card_error` 402 — the card was refused; `error` is Stripe's customer-facing message.
 * - `CS001` 409 — the quote changed (or the booking can no longer be made as paid for). Refresh the
 *   quote and start again with a NEW `request_id`. What happened to the money is in `refunded`
 *   (see `PaymentsError.refunded`): never guess it from which route answered.
 * - `CS004` 409 — this customer already booked this slot (`job_id` of the earlier booking in `details`).
 * - `CS005` 409 — outside the service area.
 * - `CS006` 409 — this checkout has ended (it failed or was refunded). Start again with a NEW `request_id`.
 *   After ANY 409 except `payment_incomplete`, the old request id is finished: mint a new one.
 * - `rejected` 409 — any other rule the database refused (message is safe to show).
 * - `unavailable` 502/503/504 — Stripe or the database could not be reached; safe to retry the same call.
 * - `server_error` 500.
 *
 * Cards only: every intent is created with `allowed_payment_method_types: ["card"]` and nothing
 * else that selects payment methods (it is mutually exclusive with `automatic_payment_methods`). Elements
 * created without a client secret (deferred mode) must match with
 * `allowedPaymentMethodTypes: ["card"]` — not `paymentMethodTypes`, which Stripe.js rejects on
 * this API version.
 */
export type PaymentsErrorCode =
  | "unauthorized"
  | "not_configured"
  | "invalid_request"
  | "consent_required"
  | "location_invalid"
  | "not_found"
  | "payment_incomplete"
  | "card_error"
  | "CS001"
  | "CS004"
  | "CS005"
  | "CS006"
  | "rejected"
  | "unavailable"
  | "server_error";

export interface PaymentsError {
  /** Safe to show to the customer. */
  error: string;
  code: PaymentsErrorCode;
  /** CS004: id of the earlier booking. */
  details?: string;
  /**
   * On 409 `CS001` only, and it means exactly:
   * - `true` — the card WAS charged and the money has already been sent back;
   * - `false` — the card WAS charged; the refund is queued and will arrive (nothing for the customer to do);
   * - absent — the card was NEVER charged (every refusal before payment, `CS006`, and a $0
   *   checkout, which only saves the card).
   * Both routes can send any of the three: `start` answers `true`/`false` when it finds this
   * request was already paid (another tab) and could not be booked.
   */
  refunded?: boolean;
  /**
   * On 409 `CS001` only, optional: the database's own sentence (≤ 300 characters, written for the
   * customer) for why the booking could not be made, sent ONLY when it is something other than
   * the price having changed — e.g. the time has passed, the address is no longer served, "This
   * payment was replaced by a newer one". Absent = the price changed. `error` keeps the stock
   * sentence plus what happened to the money; show `reason` in place of the stock sentence.
   */
  reason?: string;
}

/**
 * The `confirm_clean` arguments without the `p_` prefix. NOT sent: address and coordinates
 * (taken from `location_token`), card details, and the request id (top level).
 * The `expected_*` values are what the customer saw; the server re-quotes and answers CS001 if they moved.
 */
export interface CheckoutBooking {
  expected_total: number;
  expected_deposit: number;
  expected_cancel_hours: number;
  booking_type: BookingType;
  tier: ServiceTier;
  sqft: number;
  bedrooms: number;
  bathrooms: number;
  flooring: Flooring[];
  condition: Condition;
  /** ISO timestamps. */
  scheduled_window: string;
  scheduled_end: string;
  layout_notes: string | null;
  rooms: RoomDraft[];
  plan: PlanId | null;
}

/** POST /api/checkout/start */
export interface CheckoutStartRequest {
  /** The wizard's booking request id (uuid). Reuse it for retries of the same checkout. */
  request_id: string;
  booking: CheckoutBooking;
  /** `token` of the picked `/api/geocode` suggestion (valid 30 minutes). */
  location_token: string;
  /** Must be literally `true`: the customer ticked the authorisation checkbox. */
  consent: true;
}

/**
 * 200. `payment`: confirm with `stripe.confirmPayment`; `setup` (deposit $0, e.g. a credit):
 * confirm with `stripe.confirmSetup`. Then call `/api/checkout/complete`.
 */
export interface CheckoutStartPending {
  client_secret: string;
  intent_type: "payment" | "setup";
  /** Dollars, for display. Authoritative: comes from the database quote. */
  deposit: number;
  deposit_cents: number;
  quote: Quote;
}
/** 200 when this request id is already booked (lost response, double tap, paid in another tab). */
export interface CheckoutBooked {
  job_id: string;
}
export type CheckoutStartResponse = CheckoutStartPending | CheckoutBooked;

/** POST /api/checkout/complete */
export interface CheckoutCompleteRequest {
  request_id: string;
}
/** 200 `{job_id}` — booked (idempotent: the same answer however often it is called). */
export type CheckoutCompleteResponse = CheckoutBooked;
/** 202 — the bank has not settled yet. Call again in `retry_after_ms`; the booking also completes by webhook. */
export interface CheckoutProcessing {
  status: "processing";
  retry_after_ms: number;
}

export interface CardOnFile {
  brand: string;
  last4: string;
}

/**
 * POST /api/payments/card
 * - `{}` → `CardSetupResponse`: confirm with `stripe.confirmSetup`, then
 * - `{setup_intent: "seti_…"}` → `CardSavedResponse` (the card is now the one charged later).
 *   The second call is optional (a webhook does the same) but makes the new card show immediately.
 */
export interface CardRequest {
  setup_intent?: string;
  /**
   * First call only. Send `true` when the customer ticked the same authorisation line as at
   * checkout; it is recorded as their consent to later charges on the new card.
   */
  consent?: boolean;
}
export interface CardSetupResponse {
  client_secret: string;
  intent_type: "setup";
}
export interface CardSavedResponse {
  card: CardOnFile;
}
/** 202 from the confirm call when the setup has not finished yet. */
export type CardProcessing = CheckoutProcessing;

/** POST /api/payments/retry — re-queue a failed balance (or visit deposit) on the customer's own job. */
export interface RetryPaymentRequest {
  job_id: string;
}
/** 200. The charge itself runs in the background; the job's `balance_status` shows the outcome. */
export interface RetryPaymentResponse {
  queued: true;
}

/** `/api/geocode` results now carry `token` when the server signs locations (see `GeocodeResult`). */
export const isBooked = (r: CheckoutStartResponse | CheckoutProcessing): r is CheckoutBooked => "job_id" in r;
