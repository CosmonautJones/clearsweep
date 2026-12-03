// The Stripe checkout sheet as a state machine. Pure: StripeCheckout.tsx dispatches, this decides.
import type { Failure, Money } from "./failures";

export type CheckoutState =
  | { phase: "idle" }
  /** Asking our server for the intent. Nothing has been charged. */
  | { phase: "starting" }
  /** Stripe is confirming the card: this is where a 3-D Secure prompt appears. */
  | { phase: "confirming" }
  /** Stripe said yes; our server is creating the booking. */
  | { phase: "completing" }
  /** The bank hasn't settled yet (202): polling. */
  | { phase: "processing" }
  /** Polling gave up: the webhook will finish the booking and a notification follows. */
  | { phase: "pending" }
  | { phase: "card_error"; message: string }
  /** No booking at the price shown. `priceChanged` is false when the server refused for another reason. */
  | { phase: "quote_changed"; money: Money; message: string; priceChanged: boolean }
  | { phase: "out_of_area"; message: string }
  | { phase: "location"; message: string }
  /** Payment may have gone through but we couldn't confirm the booking: only "check again" is offered. */
  | { phase: "unconfirmed"; message: string }
  | { phase: "error"; message: string; signIn?: boolean }
  | { phase: "earlier"; jobId: string }
  | { phase: "booked"; jobId: string };

export type CheckoutEvent =
  | { type: "pay" }
  | { type: "started" }
  | { type: "confirmed" }
  | { type: "processing" }
  | { type: "poll_timeout" }
  | { type: "recheck" }
  | { type: "booked"; jobId: string }
  | { type: "card_error"; message: string }
  | { type: "fail"; failure: Failure; stage: "start" | "complete" }
  | { type: "reset" };

export const IDLE: CheckoutState = { phase: "idle" };

const PAYABLE = new Set<CheckoutState["phase"]>(["idle", "card_error", "error"]);
const BUSY = new Set<CheckoutState["phase"]>(["starting", "confirming", "completing", "processing"]);

/** A request is in flight: the sheet can't be closed and nothing can be tapped. */
export const isBusy = (s: CheckoutState) => BUSY.has(s.phase);
/** The Pay button does something only from these states (a second tap while paying is ignored). */
export const canPay = (s: CheckoutState, ready: { consent: boolean; elementReady: boolean }) =>
  PAYABLE.has(s.phase) && ready.consent && ready.elementReady;

/** How the customer pays at checkout: the card on file, or one typed into the card form. */
export type PayWith = "saved" | "new";
/**
 * Which of the two is in effect. The card on file is the default whenever there is one; it stops
 * being offered for the rest of this checkout once the server says it cannot be used.
 */
export function payWith(input: { hasSavedCard: boolean; unusable: boolean; choice: PayWith | null }): PayWith {
  if (!input.hasSavedCard || input.unusable) return "new";
  return input.choice ?? "saved";
}
/** After a failed saved-card attempt the card form is shown (same checkout, same request id), unless the failure wasn't about the card. */
export const fallsBackToForm = (f: Failure) => f.code === "card" || f.code === "saved_card" || f.code === "not_paid";
/** The card form stays on screen (and keeps what was typed) in these states. */
export const showsForm = (s: CheckoutState) => PAYABLE.has(s.phase) || s.phase === "starting" || s.phase === "confirming";

/** Where a failed server call leaves the sheet. */
export function failureState(f: Failure, stage: "start" | "complete"): CheckoutState {
  switch (f.code) {
    case "quote_changed":
      return { phase: "quote_changed", money: f.money ?? "not_charged", message: f.message, priceChanged: !f.reason };
    case "out_of_area":
      return { phase: "out_of_area", message: f.message };
    case "location":
      return { phase: "location", message: f.message };
    case "earlier_booking":
      return f.jobId ? { phase: "earlier", jobId: f.jobId } : { phase: "error", message: f.message };
    case "not_paid":
    case "card":
    case "saved_card":
      return { phase: "card_error", message: f.message };
    case "session_ended":
      // That checkout is over (any payment under it is refunded) and the caller mints a new request id.
      return { phase: "error", message: f.message };
    case "auth":
      // Signing in again is the only way forward; before Stripe confirmed, nothing was charged.
      if (stage === "start") return { phase: "error", message: f.message, signIn: true };
      return { phase: "unconfirmed", message: f.message };
    default:
      // After Stripe has confirmed, a failed `complete` must never invite a second payment.
      return stage === "complete" ? { phase: "unconfirmed", message: f.message } : { phase: "error", message: f.message };
  }
}

/**
 * Whether the request id must be thrown away after this failure. Never while the sheet says
 * "we couldn't confirm your booking": that id is the paid one, and "Check again" needs it.
 */
export function dropsRequest(f: Failure, stage: "start" | "complete"): boolean {
  if (failureState(f, stage).phase === "unconfirmed") return false;
  return !!f.spent || f.code === "quote_changed" || f.code === "session_ended";
}

/** Stripe's verdict in the return URL after a redirect-based confirmation (3-D Secure in another tab, bank pages). */
export function redirectFailed(search: string): boolean {
  return new URLSearchParams(search).get("redirect_status") === "failed";
}
export const REDIRECT_FAILED = "Your bank didn't approve that payment, so your card was not charged. Try again or use another card.";

export function transition(s: CheckoutState, e: CheckoutEvent): CheckoutState {
  switch (e.type) {
    case "reset":
      return isBusy(s) ? s : IDLE;
    case "pay":
      return PAYABLE.has(s.phase) ? { phase: "starting" } : s;
    case "started":
      return s.phase === "starting" ? { phase: "confirming" } : s;
    case "confirmed":
      return s.phase === "confirming" || s.phase === "starting" ? { phase: "completing" } : s;
    case "recheck":
      return s.phase === "unconfirmed" || s.phase === "pending" ? { phase: "completing" } : s;
    case "processing":
      return s.phase === "completing" || s.phase === "processing" ? { phase: "processing" } : s;
    case "poll_timeout":
      return s.phase === "processing" ? { phase: "pending" } : s;
    case "booked":
      // A booking is final from wherever it arrives (a slow poll may land after the timeout).
      return { phase: "booked", jobId: e.jobId };
    case "card_error":
      return s.phase === "starting" || s.phase === "confirming" ? { phase: "card_error", message: e.message } : s;
    case "fail":
      if (s.phase === "booked") return s;
      return isBusy(s) ? failureState(e.failure, e.stage) : s;
  }
}

/** Waits between `complete` polls while the bank is processing: 60 s in all. */
export const POLL_DELAYS_MS = [1000, 2000, 3000, 5000, 8000, 13000, 13000, 15000] as const;

/** Dollars → integer cents for Stripe Elements. */
export const toCents = (dollars: number) => Math.round(dollars * 100);

/** Stripe's minimum for a USD charge; the server waives anything smaller and only saves the card. */
export const MIN_CHARGE_CENTS = 50;

/**
 * Cents that will actually be taken today for a deposit in dollars: 0 when nothing is due or the
 * amount is under the minimum (then the server answers `deposit_cents: 0` with a SetupIntent).
 */
export function chargeCents(dollars: number): number {
  const c = toCents(Math.max(dollars, 0));
  return c < MIN_CHARGE_CENTS ? 0 : c;
}

/** Stripe adds these to the return URL after a redirect-based confirmation. */
export const STRIPE_RETURN_PARAMS = ["payment_intent", "payment_intent_client_secret", "setup_intent", "setup_intent_client_secret", "redirect_status", "source_redirect_slug"] as const;

/** The wizard's own query string, without what Stripe appended (the draft is keyed by it). */
export function stripStripeParams(search: string): string {
  const p = new URLSearchParams(search);
  for (const k of STRIPE_RETURN_PARAMS) p.delete(k);
  return p.toString();
}
