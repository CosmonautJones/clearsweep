import { applyCardSetup } from "./cards";
import { completeCheckout, isUuid } from "./checkout";
import { DbError, PayError, logPayments } from "./errors";
import { isStripeId, retrieveIntent, type ApiEvent } from "./stripe";
import type { Deps } from "./tasks";

/** Exactly the events the Stripe endpoint must be subscribed to (scripts/stripe-testmode.md lists the same). */
export const HANDLED_EVENTS = [
  "payment_intent.succeeded",
  "payment_intent.payment_failed",
  "setup_intent.succeeded",
  "charge.refunded",
  "charge.dispute.created",
  "refund.failed",
  "refund.updated",
  "charge.refund.updated",
] as const;

export type Handled = "booked" | "pending" | "not_booked" | "payment_recorded" | "failure_recorded" | "card_saved" | "flagged" | "ignored";

const isRow = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Acts on one verified, not-yet-seen Stripe event. Every branch is idempotent (Stripe may deliver
 * an event again after a failure, and the browser may be doing the same work at the same moment),
 * and takes only the object's id from the event: the state is read again from Stripe or decided by
 * the database, so an old or out-of-order event cannot undo a newer truth.
 * Returns what was done; throws only when the work should be retried.
 */
export async function handleStripeEvent(deps: Deps, event: ApiEvent): Promise<Handled> {
  const object = isRow(event.data?.object) ? event.data.object : {};
  const metadata = isRow(object.metadata) ? object.metadata : {};

  if (event.type === "payment_intent.succeeded" || event.type === "setup_intent.succeeded") {
    const setup = event.type === "setup_intent.succeeded";
    if (!isStripeId(object.id, setup ? "seti_" : "pi_")) return "ignored";
    const owner = await deps.db.paymentByIntent(object.id);
    if (owner?.type === "checkout") {
      // The customer paid but the browser never came back (closed tab, lost signal): book it now.
      try {
        return (await completeCheckout(deps, owner.requestId, object.id)).status === 200 ? "booked" : "pending";
      } catch (e) {
        // Only two refusals are final and leave no money hanging: the database declined to book and
        // queued the refund itself (CS001), or Stripe says the intent is not paid after all.
        // Anything else — including a database error written for users, such as "Checkout not
        // found" for an intent that IS paid — is thrown, so the event is released and answered
        // 5xx: Stripe retries for days and the failing delivery is visible in its dashboard.
        if (e instanceof PayError && (e.code === "CS001" || e.code === "payment_incomplete")) return "not_booked";
        throw e;
      }
    }
    if (setup) {
      if (metadata.purpose !== "card_update" || !isUuid(metadata.user)) return "ignored";
      try {
        return (await applyCardSetup(deps, metadata.user, await retrieveIntent(deps.stripe, object.id))) ? "card_saved" : "pending";
      } catch (e) {
        if (e instanceof PayError && e.status < 500) return "ignored";
        throw e;
      }
    }
    if (owner?.type === "payment") {
      if (owner.status !== "succeeded") await deps.db.markIntentResult(object.id, true, null);
      return "payment_recorded";
    }
    if (isUuid(metadata.task_id)) {
      // The runner charged the card and died before telling the database: the task id on the intent says whose it is.
      await deps.db.completeTask(metadata.task_id, true, object.id, null, false);
      return "payment_recorded";
    }
    return "ignored";
  }

  if (event.type === "payment_intent.payment_failed") {
    if (!isStripeId(object.id, "pi_")) return "ignored";
    const owner = await deps.db.paymentByIntent(object.id);
    const error = isRow(object.last_payment_error) ? object.last_payment_error : {};
    const message = typeof error.message === "string" && error.message.trim() ? error.message.trim().slice(0, 300) : "Your card was declined.";
    if (owner?.type === "payment" && owner.status === "pending") {
      await deps.db.markIntentResult(object.id, false, message);
      return "failure_recorded";
    }
    if (isUuid(metadata.task_id) && deps.db.markTaskIntentResult) {
      try {
        await deps.db.markTaskIntentResult(metadata.task_id, object.id, false, message);
        return "failure_recorded";
      } catch (e) {
        if (e instanceof DbError && (e.code === "PGRST202" || e.code === "42883")) return "ignored";
        throw e;
      }
    }
    return "ignored";
  }

  if (event.type === "charge.dispute.created") {
    // A customer disputed a charge with their bank. Stripe emails the owner too, but the alert puts
    // it in the app's bell (and push / email when set up) next to the clean it belongs to.
    const intent = isStripeId(object.payment_intent, "pi_") ? object.payment_intent : null;
    logPayments("webhook: dispute opened", intent ?? (isStripeId(object.id, "") ? object.id : undefined));
    await alertOwner(deps, "dispute", intent, object.amount);
    return "flagged";
  }

  if (event.type === "refund.failed" || event.type === "refund.updated" || event.type === "charge.refund.updated") {
    // A refund Stripe accepted can still bounce at the bank later. `refund.failed` says so directly;
    // the two `updated` events are only acted on when they carry that status.
    if (event.type !== "refund.failed" && object.status !== "failed") return "ignored";
    logPayments("webhook: refund failed after it was sent", isStripeId(object.id, "re_") ? object.id : undefined);
    await alertOwner(deps, "refund_failed", isStripeId(object.payment_intent, "pi_") ? object.payment_intent : null, object.amount);
    return "flagged";
  }

  if (event.type === "charge.refunded" && deps.db.recordExternalRefund) {
    const intent = isStripeId(object.payment_intent, "pi_") ? object.payment_intent : null;
    const refundsObj = isRow(object.refunds) && Array.isArray(object.refunds.data) ? object.refunds.data : [];
    let recorded = false;
    if (intent) {
      for (const raw of refundsObj) {
        if (!isRow(raw) || !isStripeId(raw.id, "re_") || raw.status === "failed" || raw.status === "canceled") continue;
        const amt = typeof raw.amount === "number" && Number.isSafeInteger(raw.amount) && raw.amount > 0 ? raw.amount : 0;
        if (!amt) continue;
        try {
          if (await deps.db.recordExternalRefund(intent, raw.id, amt)) recorded = true;
        } catch (e) {
          if (e instanceof DbError && (e.code === "PGRST202" || e.code === "42883")) break;
          throw e;
        }
      }
    }
    return recorded ? "payment_recorded" : "ignored";
  }

  return "ignored";
}

/**
 * Tells the owner in the app. A database that does not have the alert function yet (its migration
 * not applied) keeps the old behaviour, the log line alone; any other failure is thrown so the event
 * is released and Stripe delivers it again.
 */
async function alertOwner(deps: Deps, kind: "dispute" | "refund_failed", intent: string | null, amount: unknown) {
  const cents = typeof amount === "number" && Number.isSafeInteger(amount) && amount > 0 ? amount : null;
  try {
    await deps.db.alertOwner(kind, intent, cents);
  } catch (e) {
    if (e instanceof DbError && (e.code === "PGRST202" || e.code === "42883")) {
      logPayments("webhook: owner alert skipped, database not updated", e.code);
      return;
    }
    throw e;
  }
}
