import type { PaymentTask, PaymentsDb } from "./db";
import { DbError, logPayments } from "./errors";
import {
  AUTH_REQUIRED_MESSAGE,
  CARD_ONLY,
  cancelIntent,
  classifyStripeError,
  fromPaymentIntent,
  isIdempotencyMismatch,
  isStripeId,
  cardOnFile,
  type Intent,
  type RequestOpts,
  type StripeApi,
} from "./stripe";

export const MAX_TASKS = 20;
/** Everything, including the last database write, is done inside this. The route's platform limit is 60 s. */
export const RUN_BUDGET_MS = 45_000;
/**
 * The longest one task can take (two Stripe calls at TASK_TIMEOUT_MS plus the database). A task is
 * only claimed while this much of the budget is left, so a claimed task is always attempted and the
 * run still ends on time.
 */
export const TASK_WORST_MS = 15_000;
const TASK_TIMEOUT_MS = 6_000;

export interface Deps {
  stripe: StripeApi;
  db: PaymentsDb;
}
export interface RunSummary {
  processed: number;
  succeeded: number;
  /** Declines and final failures, recorded in the database. */
  failed: number;
  /** Outcome not known yet: left `processing`; the database re-issues it with the same key, or parks it after 23 h. */
  pending: number;
}
export interface TaskOutcome {
  taskId: string;
  result: "succeeded" | "failed" | "pending";
}

/** Thrown when the queue itself can't be read; `step` is safe to log. */
export class RunError extends Error {
  constructor(public step: string) {
    super(`payments run failed at ${step}`);
    this.name = "RunError";
  }
}

/**
 * Drains due payment tasks one at a time: claim one, settle it with Stripe, record the result,
 * repeat — at most `max` tasks and never past the time budget. Because a task is claimed only when
 * there is time to attempt it, none is ever left claimed and untouched.
 */
export async function runTasks(
  deps: Deps,
  opts: { max?: number; budgetMs?: number; now?: () => number } = {},
): Promise<{ summary: RunSummary; outcomes: TaskOutcome[] }> {
  const now = opts.now ?? Date.now;
  const max = Math.min(opts.max ?? MAX_TASKS, MAX_TASKS);
  const budget = opts.budgetMs ?? RUN_BUDGET_MS;
  const started = now();
  const outcomes: TaskOutcome[] = [];
  const seen = new Set<string>();
  while (outcomes.length < max && now() - started + TASK_WORST_MS <= budget) {
    let task: PaymentTask | undefined;
    try {
      [task] = await deps.db.claimTasks(1);
    } catch (e) {
      logPayments("run: claim failed", e instanceof DbError ? e.code : undefined);
      if (outcomes.length === 0) throw new RunError("claim");
      break;
    }
    // The same task twice in one run means the queue is not advancing: stop rather than spin.
    if (!task || seen.has(task.taskId)) break;
    seen.add(task.taskId);
    outcomes.push({ taskId: task.taskId, result: await settle(deps, task) });
  }
  const count = (r: TaskOutcome["result"]) => outcomes.filter((o) => o.result === r).length;
  return { summary: { processed: outcomes.length, succeeded: count("succeeded"), failed: count("failed"), pending: count("pending") }, outcomes };
}

type Verdict =
  | { ok: true; reference: string }
  /** `retryable`: a decline the database retries on its schedule; otherwise final. */
  | { ok: false; reference: string | null; error: string; retryable: boolean }
  /** Unknown outcome: record nothing. */
  | null;

async function settle(deps: Deps, task: PaymentTask): Promise<TaskOutcome["result"]> {
  let verdict: Verdict;
  try {
    verdict = task.kind === "refund" ? await refund(deps.stripe, task) : await charge(deps, task);
  } catch {
    logPayments(`run: ${task.kind} task threw`);
    verdict = null;
  }
  if (!verdict) return "pending";
  try {
    if (verdict.ok) await deps.db.completeTask(task.taskId, true, verdict.reference, null, false);
    else await deps.db.completeTask(task.taskId, false, verdict.reference, verdict.error, verdict.retryable);
  } catch (e) {
    // Stripe has answered but the database has not heard: the task stays `processing`. The
    // database hands it out again with the same idempotency key (Stripe then repeats this same
    // answer) for up to 23 hours; after that it parks the task for the owner to check in Stripe.
    logPayments(`run: ${task.kind} result not recorded`, e instanceof DbError ? e.code : undefined);
    return "pending";
  }
  return verdict.ok ? "succeeded" : "failed";
}

const final = (error: string, reference: string | null = null): Verdict => ({ ok: false, reference, error, retryable: false });
const NO_CARD = "No card on file";
const NOT_PROCESSED = "Payment could not be processed";

/** Off-session charge of the saved card for a balance or a scheduled visit's deposit. */
async function charge({ stripe, db }: Deps, task: PaymentTask): Promise<Verdict> {
  // Every request parameter except the saved card comes straight from the claimed task row and
  // nothing comes from configuration or the clock, so a re-sent attempt is the same request.
  // The amount is the database's, in whole cents, and so is the idempotency key — this code never
  // makes one up. A re-claimed task re-sends the identical request and Stripe returns the first
  // result instead of charging again; a task that arrives without a key is failed, not sent.
  if (task.amountCents <= 0 || !task.idempotencyKey) return final(NOT_PROCESSED);
  if (!isStripeId(task.stripeCustomerId, "cus_") || !task.customerId) return final(NO_CARD);
  const customer = task.stripeCustomerId;
  const opts: RequestOpts = { timeout: TASK_TIMEOUT_MS, maxNetworkRetries: 0 };
  // Which card: never "whatever Stripe has as default". Only the attached card that is the one the
  // app shows this customer (profile label) is charged; with no label — the card was removed —
  // nothing is, even if Stripe still has a card attached (a detach that never arrived).
  let label: { brand: string | null; last4: string | null };
  try {
    const profile = await db.customer(task.customerId);
    if (!profile || profile.stripeCustomerId !== customer || !profile.cardLast4) return final(NO_CARD);
    label = { brand: profile.cardBrand, last4: profile.cardLast4 };
  } catch (e) {
    // Not an answer about the card. Nothing was sent to Stripe; the task is handed out again.
    logPayments(`run: ${task.kind} card label not read`, e instanceof DbError ? e.code : undefined);
    return null;
  }
  let tried: string | null = null;
  try {
    const card = await cardOnFile(stripe, customer, label, opts);
    if (!card) return final(NO_CARD);
    tried = card.id;
    return await send(card.id);
  } catch (first) {
    // Stripe rejected the request itself, so nothing was charged. The usual reason is that the card
    // was replaced between the lookup and the charge (the payment method is gone or detached): one
    // fresh lookup, and if the card on file is now a DIFFERENT one it is tried, under the same key. If Stripe did keep the first request under that key it
    // answers an idempotency conflict instead, which `recover` turns into "unknown" — never a
    // second charge.
    let e = first;
    const rejected = classifyStripeError(first);
    if (!isIdempotencyMismatch(first) && rejected.kind === "invalid") {
      try {
        // The label is read again too: a customer who just saved a new card has a new label, and
        // looking for the old one would end the task with "no card" right after they added one.
        const profile = await db.customer(task.customerId);
        if (!profile || profile.stripeCustomerId !== customer || !profile.cardLast4) return final(NO_CARD);
        const card = await cardOnFile(stripe, customer, { brand: profile.cardBrand, last4: profile.cardLast4 }, opts);
        if (!card) return final(NO_CARD);
        if (card.id !== tried) return await send(card.id);
      } catch (second) {
        e = second;
      }
    }
    if (isIdempotencyMismatch(e)) return recover(stripe, task, opts);
    const failure = classifyStripeError(e);
    if (failure.kind === "card") return { ok: false, reference: failure.intentId, error: failure.message, retryable: true };
    if (failure.kind === "invalid") {
      logPayments(`run: ${task.kind} rejected by stripe`, failure.code);
      return final(failure.code === "resource_missing" ? NO_CARD : NOT_PROCESSED);
    }
    logPayments(`run: ${task.kind} outcome unknown`, failure.code);
    return null;
  }

  async function send(paymentMethod: string): Promise<Verdict> {
    const created = await stripe.paymentIntents.create(
      {
        amount: task.amountCents,
        currency: task.currency,
        customer,
        payment_method: paymentMethod,
        off_session: true,
        confirm: true,
        allowed_payment_method_types: CARD_ONLY,
        // Declared to the card network as a merchant-initiated charge on a stored card. Both the
        // balance (charged when the clean is approved) and a plan visit's deposit (charged when the
        // visit is generated; visits move, skip and vary in price) are "unscheduled", not a
        // fixed-date "recurring" billing.
        payment_method_options: { card: { stored_credential_usage: "unscheduled" } },
        // `attempt` is the database's idempotency key: it names this one attempt, so its result can
        // be found again even when Stripe will not replay it (see `recover`).
        metadata: { task_id: task.taskId, kind: task.kind, attempt: task.idempotencyKey, ...(task.jobId ? { job: task.jobId } : {}) },
      },
      { ...opts, idempotencyKey: task.idempotencyKey },
    );
    let intent = fromPaymentIntent(created);
    // A replayed response can be older than the truth, so anything not final is read again.
    if (intent.status !== "succeeded") intent = fromPaymentIntent(await stripe.paymentIntents.retrieve(intent.id, undefined, opts));
    return verdictOf(stripe, intent);
  }
}

/**
 * A refund needs only the intent, the amount and the key: it is sent even when the job or the
 * customer's account no longer exists (their ids are then null on the task).
 */
/** What a charge attempt's PaymentIntent, read fresh, means for the task. */
async function verdictOf(stripe: StripeApi, intent: Intent): Promise<Verdict> {
  if (intent.status === "succeeded") return { ok: true, reference: intent.id };
  if (intent.status === "processing") return null; // the webhook records the result
  if (intent.status === "requires_action" || intent.status === "requires_confirmation") {
    // Nobody is there to pass a bank challenge: release the hold and ask for a card that works.
    await cancelIntent(stripe, intent.id);
    return { ok: false, reference: intent.id, error: AUTH_REQUIRED_MESSAGE, retryable: true };
  }
  return { ok: false, reference: intent.id, error: intent.lastError?.slice(0, 300) || "Your card was declined.", retryable: true };
}

/**
 * Stripe refused to replay this attempt because the request differs from the one first sent with
 * its key (the only input not on the task row is the customer's saved card, which they may have
 * changed in between). The first request did run, so its PaymentIntent exists: it is found among
 * the customer's recent intents by the attempt key in its metadata and its real outcome recorded.
 * Not found (or the list could not be read) → still unknown; nothing is recorded and nothing new
 * is charged.
 */
async function recover(stripe: StripeApi, task: PaymentTask, opts: RequestOpts): Promise<Verdict> {
  try {
    if (!isStripeId(task.stripeCustomerId, "cus_")) return null;
    const recent = await stripe.paymentIntents.list({ customer: task.stripeCustomerId, limit: 100 }, opts);
    const first = recent.data.find((pi) => pi.metadata?.attempt === task.idempotencyKey && pi.metadata?.task_id === task.taskId);
    if (!first) {
      logPayments(`run: ${task.kind} attempt not found after an idempotency conflict`);
      return null;
    }
    return await verdictOf(stripe, fromPaymentIntent(first));
  } catch (e) {
    logPayments(`run: ${task.kind} outcome unknown`, classifyStripeError(e).code);
    return null;
  }
}

async function refund(stripe: StripeApi, task: PaymentTask): Promise<Verdict> {
  if (task.amountCents <= 0 || !task.idempotencyKey || !isStripeId(task.paymentIntentId, "pi_")) return final("Nothing to refund");
  const opts: RequestOpts = { timeout: TASK_TIMEOUT_MS, maxNetworkRetries: 0 };
  try {
    const made = await stripe.refunds.create(
      { payment_intent: task.paymentIntentId, amount: task.amountCents, metadata: { task_id: task.taskId } },
      { ...opts, idempotencyKey: task.idempotencyKey },
    );
    if (made.status === "failed" || made.status === "canceled") return final("The refund was not accepted", made.id);
    return { ok: true, reference: made.id }; // succeeded, or pending at the bank
  } catch (e) {
    const failure = classifyStripeError(e);
    if (failure.kind === "invalid" && failure.code === "charge_already_refunded") {
      // The money already went back (an earlier run, or by hand in the dashboard): record that refund.
      try {
        const list = (await stripe.refunds.list({ payment_intent: task.paymentIntentId, limit: 5 }, opts)).data;
        const existing = list.find((r) => r.status !== "failed" && r.status !== "canceled");
        if (existing) return { ok: true, reference: existing.id };
      } catch {
        return null;
      }
      return final("Already refunded");
    }
    if (failure.kind === "invalid" || failure.kind === "card") {
      logPayments("run: refund rejected by stripe", failure.code);
      return final("The refund could not be processed");
    }
    logPayments("run: refund outcome unknown", failure.code);
    return null;
  }
}
