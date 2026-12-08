import { createClient } from "@supabase/supabase-js";
import type { Quote } from "@/lib/types";
import { DbError } from "./errors";

/**
 * Every database call the payment routes make. The functions are the service-role-only `pay_…`
 * wrappers described in docs/superpowers/specs/phase3-db-interface.md; a name or shape change is
 * made here and nowhere else. All amounts crossing this boundary are integer cents.
 */
export interface PaymentsDb {
  prepareCheckout(userId: string, requestId: string, payload: Record<string, unknown>): Promise<PreparedCheckout>;
  attachCheckoutIntent(requestId: string, userId: string, intentId: string, stripeCustomerId: string): Promise<void>;
  /** The user's own checkout, or null when unknown or someone else's. */
  checkout(userId: string, requestId: string): Promise<CheckoutState | null>;
  /**
   * Tells the database Stripe has the money, as its own committed call right before finalize: if
   * finalize then never completes, the database's sweep books or refunds the checkout by itself.
   * A no-op unless the intent is the session's current one and the session is open or expired.
   */
  markCheckoutPaid(requestId: string, intentId: string, amountCents: number, brand: string | null, last4: string | null): Promise<void>;
  finalizeCheckout(requestId: string, intentId: string, amountCents: number, brand: string | null, last4: string | null): Promise<FinalizeResult>;
  claimTasks(limit: number): Promise<PaymentTask[]>;
  completeTask(taskId: string, ok: boolean, reference: string | null, error: string | null, retryable: boolean): Promise<void>;
  /** True the first time an event id is seen. */
  recordStripeEvent(id: string, type: string): Promise<boolean>;
  forgetStripeEvent(id: string): Promise<void>;
  paymentByIntent(intentId: string): Promise<IntentOwner | null>;
  markIntentResult(intentId: string, ok: boolean, error: string | null): Promise<void>;
  markTaskIntentResult?(taskId: string, intentId: string, ok: boolean, error: string | null): Promise<void>;
  recordExternalRefund?(intentId: string, refundId: string, amountCents: number): Promise<boolean>;
  customer(userId: string): Promise<CustomerRow | null>;
  /** Stores the Stripe customer unless one is stored already; returns the stored id. */
  setCustomer(userId: string, stripeCustomerId: string): Promise<string>;
  setCard(userId: string, brand: string, last4: string, consent: boolean): Promise<void>;
  /**
   * Forgets the card label and consent — or throws the database's refusal (a clean booked, a
   * payment in progress, an active plan…) having changed nothing. Repeatable: it answers the
   * stored Stripe customer id again when nothing was left to clear.
   */
  clearCard(userId: string): Promise<{ stripeCustomerId: string | null }>;
  queueBalanceRetry(userId: string, jobId: string): Promise<void>;
  /**
   * Puts a payment alert in every owner's bell (a dispute, or a refund that bounced after it was
   * sent). The intent ties it to a clean when one is known. Returns how many owners were told.
   */
  alertOwner(kind: "dispute" | "refund_failed", intentId: string | null, amountCents: number | null): Promise<number>;
}

export type PreparedCheckout =
  | { status: "booked"; jobId: string }
  | {
      status: "open";
      quote: Quote;
      /** Dollars, for display only. */
      deposit: number;
      depositCents: number;
      intentType: "payment" | "setup";
      stripeCustomerId: string | null;
      intentId: string | null;
      supersededIntentId: string | null;
      email: string | null;
      fullName: string | null;
    };
export interface CheckoutState {
  status: string;
  jobId: string | null;
  intentId: string | null;
  /** Earlier intents of this checkout that were replaced, oldest first. Empty when the database does not say. */
  supersededIntentIds: string[];
}
export interface FinalizeResult {
  status: "booked" | "quote_changed" | "amount_mismatch";
  jobId: string | null;
  refundTaskId: string | null;
  /** The database's own sentence for a refusal (written for the customer). */
  reason: string | null;
}
/** Every kind the runner charges or refunds. A tip and a late-cancellation fee (0.8) are charged like a balance. */
export const TASK_KINDS: readonly PaymentTask["kind"][] = ["balance", "deposit_visit", "refund", "tip", "cancel_fee"];
export interface PaymentTask {
  taskId: string;
  kind: "balance" | "deposit_visit" | "refund" | "tip" | "cancel_fee";
  jobId: string | null;
  /** The user to charge (null on a refund whose customer deleted their account). */
  customerId: string | null;
  amountCents: number;
  currency: string;
  stripeCustomerId: string | null;
  /** Refund: the intent to refund. */
  paymentIntentId: string | null;
  idempotencyKey: string;
}
export type IntentOwner =
  | { type: "checkout"; requestId: string; status: string; jobId: string | null }
  | { type: "payment"; status: string; taskId: string | null };
export interface CustomerRow {
  /** `app_settings.payments_mode`: only `stripe` takes cards. */
  paymentsMode: string | null;
  /** `app_settings.live`. */
  live: boolean;
  stripeCustomerId: string | null;
  email: string | null;
  fullName: string | null;
  /** The card label the app shows the customer (`profiles.card_brand` / `card_last4`); null = no card on file. */
  cardBrand: string | null;
  cardLast4: string | null;
}

type Row = Record<string, unknown>;
type RpcError = { code?: string; message?: string; details?: string | null };
/** The one supabase-js call this module uses. */
export interface RpcClient {
  rpc(fn: string, args: Row): PromiseLike<{ data: unknown; error: RpcError | null }>;
}

const str = (v: unknown, max = 500): string | null => (typeof v === "string" && v.length > 0 && v.length <= max ? v : null);
const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
/** Whole, non-negative cents — or the call is treated as failed. Never rounded here. */
const centsOf = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null);

/** Wraps a service-role client. Database error text only survives when the database wrote it for users. */
export function paymentsDb(client: RpcClient): PaymentsDb {
  async function call(fn: string, args: Row): Promise<unknown> {
    let res: { data: unknown; error: RpcError | null };
    try {
      res = await client.rpc(fn, args);
    } catch {
      throw new DbError(fn, "network", null);
    }
    if (res.error) {
      const code = typeof res.error.code === "string" ? res.error.code : "unknown";
      // P0001 is a plain `raise exception`, CS… are the app's own codes: both carry customer wording.
      const forUser = code === "P0001" || /^CS\d{3}$/.test(code);
      throw new DbError(fn, code, forUser ? str(res.error.message, 300) : null, forUser ? str(res.error.details, 100) : null);
    }
    return res.data;
  }
  const bad = (fn: string) => new DbError(fn, "bad_shape", null);

  return {
    async prepareCheckout(userId, requestId, payload) {
      const fn = "pay_prepare_checkout";
      const d = await call(fn, { p_user: userId, p_request_id: requestId, p_payload: payload });
      if (!isRow(d)) throw bad(fn);
      if (d.status === "booked") {
        const jobId = str(d.job_id);
        if (!jobId) throw bad(fn);
        return { status: "booked", jobId };
      }
      const depositCents = centsOf(d.deposit_cents);
      if (d.status !== "open" || depositCents === null || !isRow(d.quote) || typeof d.deposit !== "number") throw bad(fn);
      // The intent type follows the amount, whatever else the row says: $0 can only ever be a setup.
      return {
        status: "open",
        quote: d.quote as unknown as Quote,
        deposit: d.deposit,
        depositCents,
        intentType: depositCents === 0 ? "setup" : "payment",
        stripeCustomerId: str(d.stripe_customer_id),
        intentId: str(d.stripe_payment_intent_id),
        supersededIntentId: str(d.superseded_intent_id),
        email: str(d.email, 320),
        fullName: str(d.full_name, 200),
      };
    },
    async attachCheckoutIntent(requestId, userId, intentId, stripeCustomerId) {
      await call("pay_attach_checkout_intent", {
        p_request_id: requestId,
        p_user: userId,
        p_intent_id: intentId,
        p_stripe_customer_id: stripeCustomerId,
      });
    },
    async checkout(userId, requestId) {
      const fn = "pay_checkout";
      const d = await call(fn, { p_user: userId, p_request_id: requestId });
      if (d === null || d === undefined) return null;
      if (!isRow(d) || typeof d.status !== "string") throw bad(fn);
      const superseded = Array.isArray(d.superseded_intent_ids) ? d.superseded_intent_ids.filter((v): v is string => str(v, 255) !== null) : [];
      return { status: d.status, jobId: str(d.job_id), intentId: str(d.stripe_payment_intent_id), supersededIntentIds: superseded };
    },
    async markCheckoutPaid(requestId, intentId, amountCents, brand, last4) {
      await call("pay_mark_checkout_paid", {
        p_request_id: requestId,
        p_intent_id: intentId,
        p_amount_cents: amountCents,
        p_card_brand: brand,
        p_card_last4: last4,
      });
    },
    async finalizeCheckout(requestId, intentId, amountCents, brand, last4) {
      const fn = "pay_finalize_checkout";
      const d = await call(fn, {
        p_request_id: requestId,
        p_intent_id: intentId,
        p_amount_cents: amountCents,
        p_card_brand: brand,
        p_card_last4: last4,
      });
      if (!isRow(d)) throw bad(fn);
      const status = d.status;
      if (status !== "booked" && status !== "quote_changed" && status !== "amount_mismatch") throw bad(fn);
      const jobId = str(d.job_id);
      if (status === "booked" && !jobId) throw bad(fn);
      return { status, jobId, refundTaskId: str(d.refund_task_id), reason: str(d.reason, 300) };
    },
    async claimTasks(limit) {
      const fn = "pay_claim_payment_tasks";
      const d = await call(fn, { p_limit: limit });
      if (d === null || d === undefined) return [];
      if (!Array.isArray(d)) throw bad(fn);
      return d.map((raw) => {
        // `setof jsonb` arrives either as the objects themselves or wrapped under the function name.
        const r = isRow(raw) && isRow(raw[fn]) ? (raw[fn] as Row) : raw;
        if (!isRow(r)) throw bad(fn);
        const taskId = str(r.task_id);
        const kind = r.kind as PaymentTask["kind"];
        if (!taskId || !TASK_KINDS.includes(kind)) throw bad(fn);
        return {
          taskId,
          kind,
          jobId: str(r.job_id),
          customerId: str(r.customer_id),
          // A task with an unusable amount or key is still returned, so the runner can fail it properly.
          amountCents: centsOf(r.amount_cents) ?? 0,
          currency: str(r.currency, 3) ?? "usd",
          stripeCustomerId: str(r.stripe_customer_id),
          paymentIntentId: str(r.payment_intent_id),
          idempotencyKey: str(r.idempotency_key, 255) ?? "",
        };
      });
    },
    async completeTask(taskId, ok, reference, error, retryable) {
      await call("pay_complete_payment_task", {
        p_task_id: taskId,
        p_ok: ok,
        p_intent_or_refund_id: reference,
        p_error: error,
        p_retryable: retryable,
      });
    },
    async recordStripeEvent(id, type) {
      const fn = "pay_record_stripe_event";
      const d = await call(fn, { p_id: id, p_type: type });
      if (typeof d !== "boolean") throw bad(fn);
      return d;
    },
    async forgetStripeEvent(id) {
      await call("pay_forget_stripe_event", { p_id: id });
    },
    async paymentByIntent(intentId) {
      const fn = "pay_payment_by_intent";
      const d = await call(fn, { p_intent_id: intentId });
      if (d === null || d === undefined) return null;
      if (!isRow(d) || typeof d.status !== "string") throw bad(fn);
      if (d.type === "checkout") {
        const requestId = str(d.request_id);
        if (!requestId) throw bad(fn);
        return { type: "checkout", requestId, status: d.status, jobId: str(d.job_id) };
      }
      if (d.type === "payment") return { type: "payment", status: d.status, taskId: str(d.task_id) };
      throw bad(fn);
    },
    async markIntentResult(intentId, ok, error) {
      await call("pay_mark_intent_result", { p_intent_id: intentId, p_ok: ok, p_error: error });
    },
    async markTaskIntentResult(taskId, intentId, ok, error) {
      await call("pay_mark_task_intent_result", { p_task_id: taskId, p_intent_id: intentId, p_ok: ok, p_error: error });
    },
    async recordExternalRefund(intentId, refundId, amountCents) {
      const d = await call("pay_record_external_refund", {
        p_intent_id: intentId,
        p_refund_id: refundId,
        p_amount_cents: amountCents,
      });
      return d === true;
    },
    async customer(userId) {
      const fn = "pay_customer";
      const d = await call(fn, { p_user: userId });
      if (d === null || d === undefined) return null;
      if (!isRow(d)) throw bad(fn);
      return {
        paymentsMode: str(d.payments_mode, 40),
        live: d.live === true,
        stripeCustomerId: str(d.stripe_customer_id),
        email: str(d.email, 320),
        fullName: str(d.full_name, 200),
        cardBrand: str(d.card_brand, 40),
        cardLast4: typeof d.card_last4 === "string" && /^\d{4}$/.test(d.card_last4) ? d.card_last4 : null,
      };
    },
    async setCustomer(userId, stripeCustomerId) {
      const fn = "pay_set_customer";
      const stored = str(await call(fn, { p_user: userId, p_stripe_customer_id: stripeCustomerId }));
      if (!stored) throw bad(fn);
      return stored;
    },
    async setCard(userId, brand, last4, consent) {
      await call("pay_set_card", { p_user: userId, p_brand: brand, p_last4: last4, p_consent: consent });
    },
    async clearCard(userId) {
      const fn = "pay_clear_card";
      const d = await call(fn, { p_user: userId });
      // Documented: a JSON object with `stripe_customer_id`. A bare id is understood too. Anything
      // else — including nothing at all — is not proof the card was cleared.
      if (typeof d === "string") return { stripeCustomerId: str(d) };
      if (!isRow(d) || !("stripe_customer_id" in d)) throw bad(fn);
      if (d.stripe_customer_id !== null && str(d.stripe_customer_id) === null) throw bad(fn);
      return { stripeCustomerId: str(d.stripe_customer_id) };
    },
    async queueBalanceRetry(userId, jobId) {
      await call("pay_queue_balance_retry", { p_user: userId, p_job_id: jobId });
    },
    async alertOwner(kind, intentId, amountCents) {
      const d = await call("pay_alert_owner", { p_kind: kind, p_intent_id: intentId, p_amount_cents: amountCents });
      return typeof d === "number" && Number.isSafeInteger(d) && d >= 0 ? d : 0;
    },
  };
}

const cachedClients = new Map<string, ReturnType<typeof createClient>>();

/** Service-role client: bypasses row-level security, memoized per warm serverless container with timeout. */
export function createPaymentsDb(url: string, serviceRoleKey: string): PaymentsDb {
  const key = `${url}::${serviceRoleKey.slice(-12)}`;
  let client = cachedClients.get(key);
  if (!client) {
    client = createClient(url, serviceRoleKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: {
        fetch: (input, init) =>
          fetch(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(10_000) }),
      },
    });
    cachedClients.set(key, client);
  }
  return paymentsDb(client as unknown as RpcClient);
}
