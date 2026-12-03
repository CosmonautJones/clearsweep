// Every network call of the payments UI lives here, so a change to a route's shape is one edit.
// Nothing in this file imports Stripe: it is safe to load in the demo.
import { supabase } from "@/lib/supabase";
import type { Quote } from "@/lib/types";
import {
  PAYMENT_ROUTES,
  type CardOnFile,
  type CardRequest,
  type CheckoutBooking,
  type CheckoutCompleteRequest,
  type CheckoutStartRequest,
  type PaymentsError,
  type RetryPaymentRequest,
} from "./contract";
import { mapFailure, type Failure, type Stage } from "./failures";
import { isMissingColumn } from "./mode";
import { lookupToken, type TokenLookup } from "./locationToken";

interface Answer {
  status: number; // 0 = the request never got an answer
  body: Record<string, unknown> | null;
}

async function accessToken(): Promise<string | null> {
  try {
    const { data } = await supabase().auth.getSession();
    return data.session?.access_token ?? null;
  } catch {
    return null;
  }
}

/** Authenticated POST that never throws. */
async function post(path: string, payload: unknown): Promise<Answer> {
  const token = await accessToken();
  if (!token) return { status: 401, body: null };
  try {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload ?? {}),
      cache: "no-store",
    });
    let body: Record<string, unknown> | null = null;
    try {
      const parsed: unknown = await res.json();
      if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
    } catch {
      // An empty or non-JSON body is fine: the status carries the answer.
    }
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

const str = (v: unknown) => (typeof v === "string" && v ? v : null);
const ok = (a: Answer) => a.status >= 200 && a.status < 300;
const fail = (a: Answer, stage: Stage) => mapFailure(a.status, a.body as Partial<PaymentsError> | null, stage);
/** A 2xx whose body isn't what the contract promises. */
const malformed = (stage: Stage) => mapFailure(500, null, stage);

// ---------- Checkout ----------
export type StartResult =
  | {
      kind: "intent";
      clientSecret: string;
      intentType: "payment" | "setup";
      deposit: number;
      depositCents: number;
      quote: Quote | null;
      /** The server already confirmed with the card on file; the bank wants approval: `stripe.handleNextAction`, never `confirmPayment`. */
      authenticate: boolean;
    }
  | { kind: "booked"; jobId: string }
  /** An earlier payment for this request id is still settling: poll `complete`. */
  | { kind: "processing" }
  | Failure;

export async function startCheckout(input: { requestId: string; booking: CheckoutBooking; locationToken: string; useSavedCard?: boolean }): Promise<StartResult> {
  const payload: CheckoutStartRequest = {
    request_id: input.requestId,
    booking: input.booking,
    location_token: input.locationToken,
    consent: true,
    // Only the choice is sent. Which card that is, the server looks up itself.
    ...(input.useSavedCard ? { use_saved_card: true } : {}),
  };
  const a = await post(PAYMENT_ROUTES.checkoutStart, payload);
  if (!ok(a)) return fail(a, "start");
  if (a.status === 202) return { kind: "processing" };
  const jobId = str(a.body?.job_id);
  if (jobId) return { kind: "booked", jobId };
  const clientSecret = str(a.body?.client_secret);
  if (!clientSecret || !a.body) return malformed("start");
  const deposit = Number(a.body.deposit) || 0;
  const cents = Number(a.body.deposit_cents);
  return {
    kind: "intent",
    clientSecret,
    intentType: a.body.intent_type === "setup" ? "setup" : "payment",
    deposit,
    depositCents: Number.isInteger(cents) ? cents : Math.round(deposit * 100),
    quote: (a.body.quote as Quote | undefined) ?? null,
    authenticate: a.body.next_action === "authenticate",
  };
}

export type CompleteResult = { kind: "booked"; jobId: string } | { kind: "processing"; retryAfterMs: number | null } | Failure;

/** Idempotent: safe to call as often as needed for the same request id. */
export async function completeCheckout(requestId: string): Promise<CompleteResult> {
  const payload: CheckoutCompleteRequest = { request_id: requestId };
  const a = await post(PAYMENT_ROUTES.checkoutComplete, payload);
  if (!ok(a)) return fail(a, "complete");
  if (a.status === 202) return { kind: "processing", retryAfterMs: Number(a.body?.retry_after_ms) || null };
  const jobId = str(a.body?.job_id);
  return jobId ? { kind: "booked", jobId } : malformed("complete");
}

// ---------- Saved card ----------
/** `consent`: the customer ticked the authorisation line (recorded as consent to later charges on the new card). */
export async function createCardSetup(consent: boolean): Promise<{ kind: "setup"; clientSecret: string } | Failure> {
  const payload: CardRequest = consent ? { consent: true } : {};
  const a = await post(PAYMENT_ROUTES.card, payload);
  if (!ok(a)) return fail(a, "card");
  const clientSecret = str(a.body?.client_secret);
  return clientSecret ? { kind: "setup", clientSecret } : malformed("card");
}

/**
 * Tell the server the SetupIntent was confirmed so the new card shows straight away. Optional: a
 * webhook saves the card too, so `processing` and failures here are not errors for the customer.
 */
export async function saveCard(setupIntentId: string): Promise<{ kind: "saved"; card: CardOnFile | null } | { kind: "processing" } | Failure> {
  const payload: CardRequest = { setup_intent: setupIntentId };
  const a = await post(PAYMENT_ROUTES.card, payload);
  if (!ok(a)) return fail(a, "card");
  if (a.status === 202) return { kind: "processing" };
  const card = a.body?.card as Partial<CardOnFile> | undefined;
  return { kind: "saved", card: card && typeof card.last4 === "string" ? { brand: String(card.brand ?? ""), last4: card.last4 } : null };
}

/** "Remove card". A refusal's `message` is the database's own sentence (a clean booked, a plan to pause…). */
export async function removeCard(): Promise<{ kind: "removed" } | Failure> {
  const payload: CardRequest = { remove: true };
  const a = await post(PAYMENT_ROUTES.card, payload);
  if (!ok(a)) return fail(a, "card");
  return a.body?.removed === true ? { kind: "removed" } : malformed("card");
}

/** Re-queue a failed balance (or visit deposit) on the customer's own job, e.g. after a card update. */
export async function retryPayment(jobId: string): Promise<{ kind: "queued" } | Failure> {
  const payload: RetryPaymentRequest = { job_id: jobId };
  const a = await post(PAYMENT_ROUTES.retry, payload);
  return ok(a) ? { kind: "queued" } : fail(a, "retry");
}

// ---------- Location ----------
/**
 * A fresh signed token for an address the customer already chose (tokens last 30 minutes; a booking
 * with photos can take longer, and a saved address has none). Only an exact match of label and
 * coordinates counts; otherwise the customer picks the address again.
 */
export async function findLocationToken(chosen: { address: string; lat: number; lng: number }): Promise<TokenLookup> {
  const token = await accessToken();
  if (!token) return { kind: "none" };
  try {
    const res = await fetch(`/api/geocode?q=${encodeURIComponent(chosen.address)}`, { headers: { Authorization: `Bearer ${token}` }, cache: "no-store" });
    if (!res.ok) return { kind: "none" };
    const body = (await res.json()) as { results?: { label: string; lat: number; lng: number; token?: string }[] };
    return lookupToken(Array.isArray(body.results) ? body.results : [], chosen);
  } catch {
    return { kind: "none" };
  }
}

// ---------- Database reads ----------
/** `app_settings.payments_mode`: "simulated" when the column doesn't exist yet. Throws on other failures. */
export async function fetchDbPaymentsMode(): Promise<string> {
  const { data, error } = await supabase().from("app_settings").select("payments_mode").limit(1).maybeSingle();
  if (error) {
    if (isMissingColumn(error)) return "simulated";
    throw error;
  }
  return String((data as { payments_mode?: unknown } | null)?.payments_mode ?? "simulated");
}
