import type { CardSavedResponse, CardSetupResponse, CheckoutProcessing } from "./contract";
import { ensureCustomer, RETRY_AFTER_MS } from "./checkout";
import { PayError } from "./errors";
import { CARD_ONLY, fromSetupIntent, retrieveIntent, type Intent } from "./stripe";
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
  if (!intent.card) throw new PayError(409, "rejected", "Only cards can be saved for later payments.");
  // Stripe first: the card shown in the app must be the card that will actually be charged.
  await deps.stripe.customers.update(profile.stripeCustomerId, { invoice_settings: { default_payment_method: intent.paymentMethod } });
  await deps.db.setCard(userId, intent.card.brand, intent.card.last4, intent.metadata.consent === "1");
  return { card: intent.card };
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
