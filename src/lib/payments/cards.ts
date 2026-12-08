import type { CardRemovedResponse, CardSavedResponse, CardSetupResponse, CheckoutProcessing } from "./contract";
import { ensureCustomer, RETRY_AFTER_MS } from "./checkout";
import { PayError, logPayments } from "./errors";
import { CARD_ONLY, detachCards, fromSetupIntent, retrieveIntent, type Intent } from "./stripe";
import type { Deps } from "./tasks";

const NOT_FOUND = () => new PayError(404, "not_found", "We couldn't find that.");
const NOT_SWITCHED_ON = () => new PayError(409, "rejected", "Card payments are not switched on yet.");
/** Cards exist only on a live site in Stripe mode; both steps of "Update card" check it. */
const takesCards = (profile: { paymentsMode: string | null; live: boolean }) => profile.paymentsMode === "stripe" && profile.live;

/** "Update card", step 1: a SetupIntent for the user's own Stripe customer. */
export async function beginCardSetup(deps: Deps, userId: string, consent: boolean): Promise<CardSetupResponse> {
  const profile = await deps.db.customer(userId);
  if (!profile) throw NOT_FOUND();
  // No Stripe customer is ever created for a site that does not take card payments (demo, or before go-live).
  if (!takesCards(profile)) throw NOT_SWITCHED_ON();
  let customer = profile.stripeCustomerId;
  if (!customer) customer = await deps.db.setCustomer(userId, await ensureCustomer(deps.stripe, userId, profile));
  const intent = fromSetupIntent(
    await deps.stripe.setupIntents.create({
      customer,
      usage: "off_session",
      allowed_payment_method_types: CARD_ONLY,
      metadata: { user: userId, purpose: "card_update", consent: consent ? "1" : "0" },
    }),
  );
  if (!intent.clientSecret) throw new PayError(502, "unavailable", "We couldn't reach the payment provider. Try again.");
  return { client_secret: intent.clientSecret, intent_type: "setup" };
}

/**
 * Makes a finished "Update card" SetupIntent the card on file. Used by the card route (step 2) and
 * by the `setup_intent.succeeded` webhook; doing it twice changes nothing. The intent must belong
 * to the Stripe customer stored for this user — an id copied from someone else is "not found".
 */
export async function applyCardSetup(deps: Deps, userId: string, intent: Intent): Promise<CardSavedResponse | null> {
  const profile = await deps.db.customer(userId);
  if (profile && !takesCards(profile)) throw NOT_SWITCHED_ON();
  if (!profile?.stripeCustomerId || intent.customer !== profile.stripeCustomerId) throw NOT_FOUND();
  if (intent.kind !== "setup" || intent.metadata.purpose !== "card_update" || intent.metadata.user !== userId) throw NOT_FOUND();
  if (intent.status === "processing") return null;
  if (intent.status !== "succeeded" || !intent.paymentMethod)
    throw new PayError(409, "payment_incomplete", "This card has not been saved yet.");
  // A Link account (possibly a bank account) arrives dressed as a card; the form asks for cards only.
  if (!intent.card || intent.viaLink) throw new PayError(409, "rejected", "Only cards can be saved for later payments.");
  // Stripe first: the card shown in the app must be the card that will actually be charged.
  await deps.stripe.customers.update(profile.stripeCustomerId, { invoice_settings: { default_payment_method: intent.paymentMethod } });
  await deps.db.setCard(userId, intent.card.brand, intent.card.last4, intent.metadata.consent === "1");
  try {
    // One card on file: the card this one replaces is detached, so it can never be charged again.
    await detachCards(deps.stripe, profile.stripeCustomerId, intent.paymentMethod);
  } catch {
    logPayments("card: old card not detached"); // the new card is the default either way; the next save or removal detaches it
  }
  return { card: intent.card };
}

/**
 * "Remove card". The database decides first, and alone, whether the card may go (it refuses while
 * a clean is booked, a payment is running or owed, or a plan is active) and clears the label and
 * the consent; only then is every card of the user's own Stripe customer detached, which makes
 * them unchargeable for good. If Stripe cannot be reached at that point the answer is an error
 * the customer can retry — never "removed" — and the retry runs both steps again.
 */
export async function removeCard(deps: Deps, userId: string): Promise<CardRemovedResponse> {
  const profile = await deps.db.customer(userId);
  if (!profile) throw NOT_FOUND();
  if (!takesCards(profile)) throw NOT_SWITCHED_ON();
  const cleared = await deps.db.clearCard(userId);
  // The customer id is the database's, looked up by the signed-in user; nothing comes from the request.
  const customer = cleared.stripeCustomerId ?? profile.stripeCustomerId;
  if (customer) await detachCards(deps.stripe, customer, null);
  return { removed: true };
}

/** "Update card", step 2 (optional — the webhook does the same): confirm a SetupIntent the browser just completed. */
export async function confirmCardSetup(
  deps: Deps,
  userId: string,
  setupIntentId: string,
): Promise<{ status: 200; body: CardSavedResponse } | { status: 202; body: CheckoutProcessing }> {
  const saved = await applyCardSetup(deps, userId, await retrieveIntent(deps.stripe, setupIntentId));
  return saved ? { status: 200, body: saved } : { status: 202, body: { status: "processing", retry_after_ms: RETRY_AFTER_MS } };
}
