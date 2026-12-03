import { verifyLocation } from "@/lib/geocode/token";
import type { CheckoutBooked, CheckoutProcessing, CheckoutStartPending, CheckoutStartResponse } from "./contract";
import { DbError, PayError, logPayments } from "./errors";
import {
  CARD_ONLY,
  cancelIntent,
  classifyStripeError,
  detachCards,
  fromPaymentIntent,
  fromSetupIntent,
  retrieveIntent,
  savedCard,
  type Intent,
  type StripeApi,
} from "./stripe";
import { runTasks, type Deps } from "./tasks";

export const RETRY_AFTER_MS = 2500;
const PROCESSING: CheckoutProcessing = { status: "processing", retry_after_ms: RETRY_AFTER_MS };
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);

const invalid = (what: string) => new PayError(400, "invalid_request", `Check ${what} and try again.`);
const isRow = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const num = (v: unknown, max: number) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max;
const word = (v: unknown) => typeof v === "string" && /^[a-z_]{1,40}$/.test(v);
const when = (v: unknown) => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));

export interface StartInput {
  requestId: string;
  locationToken: string;
  /** `confirm_clean` arguments (`p_…`) — everything except the location, which the token decides. */
  booking: Record<string, unknown>;
  /** Pay with the card on file. A yes/no only: which card that is, is the server's to find out. */
  useSavedCard: boolean;
}

/**
 * Shape check of a start request. Only the listed booking fields are passed on: an address,
 * coordinates, amount or card detail sent by the browser is dropped here. The business rules
 * (window, rooms, service area, price) are the database's.
 */
export function parseStart(raw: unknown): StartInput {
  if (!isRow(raw)) throw invalid("the request");
  if (!isUuid(raw.request_id)) throw invalid("the request");
  if (raw.consent !== true) throw new PayError(400, "consent_required", "Please authorise the card to continue.");
  if (!(raw.use_saved_card === undefined || typeof raw.use_saved_card === "boolean")) throw invalid("the request");
  if (typeof raw.location_token !== "string" || !raw.location_token)
    throw new PayError(400, "location_invalid", "Pick your address from the suggestions again.");
  const b = raw.booking;
  if (!isRow(b)) throw invalid("the booking");
  if (!num(b.expected_total, 1e6) || !num(b.expected_deposit, 1e6) || !num(b.expected_cancel_hours, 1e4)) throw invalid("the quote");
  if (!word(b.booking_type) || !word(b.tier) || !word(b.condition)) throw invalid("the booking");
  if (!num(b.sqft, 1e5) || !num(b.bedrooms, 100) || !num(b.bathrooms, 100)) throw invalid("the home details");
  if (!Array.isArray(b.flooring) || b.flooring.length > 10 || !b.flooring.every(word)) throw invalid("the home details");
  if (!when(b.scheduled_window) || !when(b.scheduled_end)) throw invalid("the time");
  if (!(b.layout_notes === null || b.layout_notes === undefined || (typeof b.layout_notes === "string" && b.layout_notes.length <= 4000)))
    throw invalid("the notes");
  if (!Array.isArray(b.rooms) || b.rooms.length > 60 || !b.rooms.every(isRow)) throw invalid("the rooms");
  if (!(b.plan === null || b.plan === undefined || word(b.plan))) throw invalid("the plan");
  return {
    requestId: raw.request_id.toLowerCase(),
    locationToken: raw.location_token,
    useSavedCard: raw.use_saved_card === true,
    booking: {
      p_expected_total: b.expected_total,
      p_expected_deposit: b.expected_deposit,
      p_expected_cancel_hours: b.expected_cancel_hours,
      p_booking_type: b.booking_type,
      p_tier: b.tier,
      p_sqft: b.sqft,
      p_bedrooms: b.bedrooms,
      p_bathrooms: b.bathrooms,
      p_flooring: b.flooring,
      p_condition: b.condition,
      p_scheduled_window: b.scheduled_window,
      p_scheduled_end: b.scheduled_end,
      p_layout_notes: b.layout_notes ?? null,
      p_rooms: b.rooms,
      p_plan: b.plan ?? null,
    },
  };
}

/** Intents the customer can still pay. */
const PAYABLE = new Set(["requires_payment_method", "requires_confirmation", "requires_action"]);

/** The user's Stripe customer, created once: the idempotency key makes concurrent first checkouts agree. */
export async function ensureCustomer(
  stripe: StripeApi,
  userId: string,
  known: { stripeCustomerId: string | null; email: string | null; fullName: string | null },
): Promise<string> {
  if (known.stripeCustomerId) return known.stripeCustomerId;
  const made = await stripe.customers.create(
    { ...(known.email ? { email: known.email } : {}), ...(known.fullName ? { name: known.fullName } : {}), metadata: { user: userId } },
    { idempotencyKey: `customer:${userId}` },
  );
  return made.id;
}

/**
 * POST /api/checkout/start. Validates and prices the booking in the database, then returns the
 * client secret of the PaymentIntent (or SetupIntent when nothing is due now) for exactly the
 * database's deposit. Safe to repeat: the same request id gets the same intent while the deposit
 * is unchanged, and a request that was already paid is completed instead of charged again.
 */
export async function startCheckout(
  deps: Deps,
  userId: string,
  input: StartInput,
  signingSecret: string,
  now = Date.now(),
): Promise<{ status: 200; body: CheckoutStartResponse } | { status: 202; body: CheckoutProcessing }> {
  const place = verifyLocation(input.locationToken, signingSecret, now);
  if (!place) throw new PayError(400, "location_invalid", "Pick your address from the suggestions again.");
  // The location is the server's: whatever the browser believes, the signed values are booked.
  const payload = { ...input.booking, p_address: place.label, p_lat: place.lat, p_lng: place.lng, consent: true };

  let prepared;
  try {
    prepared = await deps.db.prepareCheckout(userId, input.requestId, payload);
  } catch (e) {
    // CS006 normally means "closed, start over". But a checkout the database knows is PAID is
    // closed to new attempts for the opposite reason: the money is in and the booking is pending.
    // Finish that booking; sending the customer off to pay again would charge them twice.
    if (e instanceof DbError && e.code === "CS006") {
      const session = await deps.db.checkout(userId, input.requestId);
      if (session?.status === "paid" && session.intentId) return completeCheckout(deps, input.requestId, session.intentId);
    }
    throw e;
  }
  if (prepared.status === "booked") return { status: 200, body: { job_id: prepared.jobId } };

  // An intent replaced because the deposit changed must be dead before a new one is offered. If it
  // turns out to be paid (another tab), that payment is settled first and this request ends there.
  if (prepared.supersededIntentId) {
    const settled = await retire(deps, input.requestId, prepared.supersededIntentId);
    if (settled) return settled;
  }
  const existing = prepared.intentId ? await retrieveIntent(deps.stripe, prepared.intentId) : null;
  if (existing && (existing.status === "succeeded" || existing.status === "processing")) {
    // Already paid (lost response, second tab): finish that booking; never take a second payment.
    const done = await completeCheckout(deps, input.requestId, existing.id);
    return done.status === 200 ? { status: 200, body: done.body } : done;
  }

  const pending = (intent: Intent): { status: 200; body: CheckoutStartPending } => {
    if (!intent.clientSecret) throw new PayError(502, "unavailable", "We couldn't reach the payment provider. Try again.");
    return {
      status: 200,
      body: {
        client_secret: intent.clientSecret,
        intent_type: intent.kind,
        deposit: prepared.deposit,
        deposit_cents: prepared.depositCents,
        quote: prepared.quote,
      },
    };
  };
  // Paying with the card on file confirms that same intent here, on the server, instead of
  // handing it to the card form: the request id, the intent and its idempotency key are the same.
  const offer = (intent: Intent) => (input.useSavedCard ? payWithSavedCard(deps, userId, input.requestId, intent, pending) : pending(intent));
  if (existing && PAYABLE.has(existing.status) && existing.kind === prepared.intentType && existing.amount === prepared.depositCents)
    return offer(existing);

  // The stored intent no longer fits (other amount or kind, or cancelled): retire it BEFORE a new
  // one exists, so there is never a moment with two payable intents for one checkout.
  if (existing && existing.status !== "canceled") {
    const settled = await retire(deps, input.requestId, existing.id);
    if (settled) return settled;
  }

  const customer = await ensureCustomer(deps.stripe, userId, prepared);
  const metadata = { checkout_session: input.requestId, user: userId };
  // One intent per (request, amount). When an earlier intent for this request is dead (cancelled,
  // or replaced because the deposit changed) the key also names it, so Stripe cannot hand it back.
  const prior = existing?.id ?? prepared.supersededIntentId;
  const idempotencyKey = `checkout:${input.requestId}:${prepared.depositCents}${prior ? `:after:${prior}` : ""}`;
  const intent =
    prepared.intentType === "setup"
      ? fromSetupIntent(
          await deps.stripe.setupIntents.create(
            { customer, usage: "off_session", allowed_payment_method_types: CARD_ONLY, metadata },
            { idempotencyKey },
          ),
        )
      : fromPaymentIntent(
          await deps.stripe.paymentIntents.create(
            {
              amount: prepared.depositCents,
              currency: "usd",
              customer,
              setup_future_usage: "off_session",
              allowed_payment_method_types: CARD_ONLY,
              metadata,
            },
            { idempotencyKey },
          ),
        );
  await deps.db.attachCheckoutIntent(input.requestId, userId, intent.id, customer);
  return offer(intent);
}

const SAVED_CARD_UNAVAILABLE = () =>
  new PayError(402, "saved_card_unavailable", "Your saved card can't be used for this payment. Enter a card to continue.");

/** `private.clean_brand` in the database: how a brand is stored on the profile. */
export const cleanBrand = (brand: string | null | undefined) =>
  (brand ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_ ]/g, "")
    .trim()
    .slice(0, 20);

/**
 * Pays an open checkout intent with the customer's card on file, with the customer present.
 *
 * - WHICH card: the one Stripe lists as attached to this user's own Stripe customer. Nothing the
 *   browser sent is used, and the card must be the one the app shows as on file (same last four
 *   and brand as the profile) — otherwise nothing is charged and the customer types a card.
 * - HOW MUCH: the intent's amount, which is the database's deposit; untouched here.
 * - It is an on-session confirmation (no `off_session`): the bank may ask for 3-D Secure, and then
 *   the intent comes back `requires_action` for the browser's `stripe.handleNextAction`.
 * - A decline answers 402 with Stripe's sentence and leaves the same intent payable, so the
 *   customer can type another card on the same screen under the same request id.
 */
async function payWithSavedCard(
  deps: Deps,
  userId: string,
  requestId: string,
  intent: Intent,
  pending: (intent: Intent) => { status: 200; body: CheckoutStartPending },
): Promise<{ status: 200; body: CheckoutStartResponse } | { status: 202; body: CheckoutProcessing }> {
  const profile = await deps.db.customer(userId);
  if (!profile?.stripeCustomerId || !profile.cardLast4 || intent.customer !== profile.stripeCustomerId) throw SAVED_CARD_UNAVAILABLE();
  const card = await savedCard(deps.stripe, profile.stripeCustomerId);
  const shown = cleanBrand(profile.cardBrand);
  if (!card || card.last4 !== profile.cardLast4 || (shown && shown !== "card" && shown !== cleanBrand(card.brand))) throw SAVED_CARD_UNAVAILABLE();

  const params = { payment_method: card.id, use_stripe_sdk: true } as const;
  let now: Intent;
  try {
    now =
      intent.kind === "setup"
        ? fromSetupIntent(await deps.stripe.setupIntents.confirm(intent.id, params))
        : fromPaymentIntent(await deps.stripe.paymentIntents.confirm(intent.id, params));
  } catch (e) {
    // A decline is the bank's answer: it goes to the customer as it is (402).
    if (classifyStripeError(e).kind === "card") throw e;
    // Anything else (a second tap confirmed it first, a timeout) says nothing about the payment:
    // Stripe's current state does. Only a state that is not paid and not waiting re-throws.
    now = await retrieveIntent(deps.stripe, intent.id);
    if (now.status !== "succeeded" && now.status !== "processing" && !(now.status === "requires_action" && now.paymentMethod === card.id)) throw e;
  }
  if (now.status === "succeeded" || now.status === "processing") return completeCheckout(deps, requestId, now.id);
  if (now.status === "requires_action") {
    const answer = pending(now);
    return { status: 200, body: { ...answer.body, next_action: "authenticate", saved_card: { brand: card.brand, last4: card.last4 } } };
  }
  throw new PayError(402, "card_error", "Your card was declined. Try again or use another card.");
}

/**
 * Makes sure an intent this checkout no longer wants can do no harm. Cancelled → null (carry on).
 * If Stripe would not cancel it, it is read again: a paid or settling intent goes down the normal
 * completion path — the database answers `amount_mismatch` for a replaced intent and queues its
 * full refund in the same transaction — and that outcome (409 CS001 with `refunded`, or 202 while
 * the bank settles) is the answer to this request. A paid intent is never just left behind, and
 * a cancel that fails for any other reason is caught later by the webhook.
 */
async function retire(deps: Deps, requestId: string, intentId: string) {
  if (await cancelIntent(deps.stripe, intentId)) return null;
  const now = await retrieveIntent(deps.stripe, intentId);
  if (now.status === "canceled") return null;
  if (now.status === "succeeded" || now.status === "processing") return completeCheckout(deps, requestId, now.id);
  // Unpaid, and Stripe would not cancel it just now. The database remembers it as replaced: if it
  // is ever paid, its `payment_intent.succeeded` event goes down the same path and is refunded.
  logPayments("start: old intent could not be cancelled");
  return null;
}

/** How many replaced intents of one checkout are looked at in Stripe (newest first). */
const MAX_SUPERSEDED_CHECKED = 5;

/** POST /api/checkout/complete: the caller's own checkout, looked up by request id. */
export async function completeOwnCheckout(deps: Deps, userId: string, requestId: string) {
  const session = await deps.db.checkout(userId, requestId);
  // Unknown and somebody else's look the same from outside.
  if (!session) throw new PayError(404, "not_found", "We couldn't find that checkout.");
  if (session.status === "booked" && session.jobId) return { status: 200 as const, body: { job_id: session.jobId } };

  // The current intent first: open, paid, expired (a paid checkout is still booked after its two
  // hours) and failed (the answer then says where the refund is) are all decided by Stripe's
  // state and the database.
  let unpaid: PayError | null = null;
  if (session.intentId) {
    try {
      return await completeCheckout(deps, requestId, session.intentId);
    } catch (e) {
      if (!(e instanceof PayError && e.code === "payment_incomplete")) throw e;
      unpaid = e;
    }
  }
  // Nothing paid on the current intent — but this customer may have paid an EARLIER intent of the
  // same checkout (another tab, before the deposit changed). "Not charged" would then be a lie:
  // settle that payment through the same path (the database queues its refund) and say so, or
  // wait while it is still with the bank.
  let settling = false;
  for (const old of session.supersededIntentIds.slice(-MAX_SUPERSEDED_CHECKED).reverse()) {
    try {
      const done = await completeCheckout(deps, requestId, old);
      if (done.status === 200) return done; // the database booked after all: its answer stands
      settling = true;
    } catch (e) {
      if (!(e instanceof PayError && e.code === "payment_incomplete")) throw e; // CS001 with `refunded`, or a failure to retry
    }
  }
  if (settling) return { status: 202 as const, body: PROCESSING };
  // Closed without any payment: nothing can be completed under this request id any more.
  if (!session.intentId && session.status === "failed") throw new PayError(409, "CS006", "This checkout has ended. Start again.");
  throw unpaid ?? new PayError(409, "payment_incomplete", "This payment has not been completed.");
}

/**
 * Books a checkout whose intent Stripe says has succeeded. Called by the complete route, by start
 * (resume) and by the webhook — in any order and any number of times: the database books once and
 * answers the same job id to everyone. The only inputs trusted are Stripe's own, read fresh here.
 */
export async function completeCheckout(
  deps: Deps,
  requestId: string,
  intentId: string,
): Promise<{ status: 200; body: CheckoutBooked } | { status: 202; body: CheckoutProcessing }> {
  const intent = await retrieveIntent(deps.stripe, intentId);
  if (intent.metadata.checkout_session !== requestId) {
    // Not a refusal the customer can act on, and for a paid intent not something to wave through:
    // callers treat this as a failure to retry and investigate.
    logPayments("complete: intent does not belong to this checkout");
    throw new PayError(500, "server_error", "Something went wrong. Try again.");
  }
  if (intent.status === "processing") return { status: 202, body: PROCESSING };
  if (intent.status !== "succeeded")
    throw new PayError(409, "payment_incomplete", intent.lastError?.slice(0, 300) || "This payment has not been completed.");
  const charged = intent.kind === "payment" && intent.amountReceived > 0;

  // What Stripe still holds for this intent — normally the whole deposit; less, possibly nothing,
  // when some of it was refunded outside the app. The database is always told this figure (never
  // skipped, even at zero): it books only when it is exactly the deposit, and otherwise closes the
  // checkout and queues the refund of whatever remainder there is.
  const held = Math.max(intent.amountReceived - intent.amountRefunded, 0);
  const brand = intent.card?.brand ?? null;
  const last4 = intent.card?.last4 ?? null;
  try {
    // First, and on its own, record that Stripe has the money. From here on the database can
    // finish the job without us: its sweep books or refunds any checkout left `paid`.
    await deps.db.markCheckoutPaid(requestId, intent.id, held, brand, last4);
  } catch (e) {
    // The safety net could not be set; the booking itself must still be tried.
    logPayments("complete: paid checkout not marked", e instanceof DbError ? e.code : undefined);
  }
  const result = await deps.db.finalizeCheckout(requestId, intent.id, held, brand, last4);
  if (result.status === "booked" && result.jobId) {
    if (intent.viaLink) logPayments("complete: paid through Link, not a typed card"); // the form asks for cards only; see scripts/stripe-testmode.md
    await keepOnlyThisCard(deps, intent);
    return { status: 200, body: { job_id: result.jobId } };
  }
  // No booking for this payment.
  if (!charged) throw notBooked("not_charged", result.reason);
  // Everything already went back (refunded outside the app, or by an earlier call): nothing is owed.
  if (held === 0) throw notBooked("refunded", result.reason);
  // The database has queued the refund of what is held in the same transaction; send it now
  // rather than wait for the next scheduled run, and say "refunded" only if Stripe accepted it.
  let sent = false;
  if (result.refundTaskId) {
    try {
      const { outcomes } = await runTasks(deps, { max: 3, budgetMs: 25_000 });
      sent = outcomes.some((o) => o.taskId === result.refundTaskId && o.result === "succeeded");
    } catch {
      sent = false; // still queued: the scheduled run sends it
    }
  }
  throw notBooked(sent ? "refunded" : "refund_queued", result.reason);
}

/**
 * After a booking: the card just used becomes the one charged for the balance and later visits,
 * and every other card of the customer is detached (one card on file). Best effort — the booking
 * stands whatever happens here, and both the webhook and the browser's call run it.
 *
 * It only acts while the card on the profile is this intent's card. The database writes that label
 * when it makes the booking, so on a first completion they always agree; when a much later replay
 * of an old checkout arrives (a re-delivered webhook, a stored request id) the customer may have
 * changed card since, and their current card must not be replaced by, or detached for, an old one.
 */
async function keepOnlyThisCard(deps: Deps, intent: Intent) {
  // `metadata.user` was written by this server when it created the intent (and its checkout was just matched above).
  const userId = intent.metadata.user;
  if (!intent.customer || !intent.paymentMethod || !intent.card || !isUuid(userId)) return;
  try {
    const profile = await deps.db.customer(userId);
    if (profile?.stripeCustomerId !== intent.customer || profile.cardLast4 !== intent.card.last4 || cleanBrand(profile.cardBrand) !== cleanBrand(intent.card.brand)) return;
    await deps.stripe.customers.update(intent.customer, { invoice_settings: { default_payment_method: intent.paymentMethod } });
    await detachCards(deps.stripe, intent.customer, intent.paymentMethod);
  } catch {
    logPayments("complete: default card not set"); // the runner falls back to the newest saved card
  }
}

const STOCK = "Your quote changed. Review the updated estimate before confirming.";

/**
 * 409 CS001. `refunded` in the body means exactly: true — the card was charged and the money has
 * already been sent back; false — charged, and the refund is queued and will arrive; absent — the
 * card was never charged (start-stage refusals, and a $0 checkout's SetupIntent).
 * `reason` is the database's own sentence for why it would not book, passed on only when it is
 * something other than the price having changed (e.g. the time slot has passed).
 */
function notBooked(money: "refunded" | "refund_queued" | "not_charged", dbReason: string | null): PayError {
  const reason = dbReason && !/^your quote changed\b/i.test(dbReason) ? { reason: dbReason } : {};
  if (money === "not_charged") return new PayError(409, "CS001", `${STOCK} Your card was not charged.`, reason);
  return money === "refunded"
    ? new PayError(409, "CS001", `${STOCK} Your payment has been refunded.`, { refunded: true, ...reason })
    : new PayError(409, "CS001", `${STOCK} Your payment is being refunded.`, { refunded: false, ...reason });
}
