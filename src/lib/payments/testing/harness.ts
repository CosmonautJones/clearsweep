/**
 * Test doubles for the payment routes: a hand-written fake of the Stripe SDK slice the app uses
 * (`StripeApi`) and an in-memory database that answers the `pay_…` functions. No network, no keys.
 * Only test files import this.
 */
import { vi } from "vitest";
import { signLocation } from "@/lib/geocode/token";
import type { ApiCustomer, ApiPaymentIntent, ApiPaymentMethod, ApiRefund, ApiSetupIntent, RequestOpts, StripeApi } from "@/lib/payments/stripe";

export const SECRETS = {
  stripe: "sk_test_DUMMYstripekey111",
  webhook: "whsec_DUMMYwebhook222",
  payments: "payments-secret-DUMMY-333",
  signing: "geocode-signing-DUMMY-444",
  service: "service-role-DUMMY-555",
} as const;
/** Things that must never appear in a response or a log line. */
export const PRIVATE = [...Object.values(SECRETS), "alex@example.com", "Alex Rivera", "4242424242424242", "410 East Cross Street"];

export const ALEX = "11111111-1111-4111-8111-111111111111";
export const BLAKE = "22222222-2222-4222-8222-222222222222";
export const REQUEST = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
export const PLACE = { label: "410 East Cross Street, Ypsilanti, MI 48198", lat: 42.2459, lng: -83.6087 };

type Row = Record<string, unknown>;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

/** An error shaped like the SDK's (`type` is the class name, `code` Stripe's code). */
export function stripeError(type: string, code: string, message = "boom", extra: Row = {}) {
  return Object.assign(new Error(`${message} ${SECRETS.stripe}`), { type, code, ...extra });
}
/** Stripe's card error keeps a customer-facing message; ours carries no secret so it may be shown. */
export function cardError(code: string, message: string, intentId?: string) {
  return Object.assign(new Error(message), { type: "StripeCardError", code, payment_intent: intentId ? { id: intentId } : undefined });
}

export class FakeStripe implements StripeApi {
  key = "";
  calls: { op: string; params: unknown; opts?: RequestOpts }[] = [];
  intents = new Map<string, ApiPaymentIntent>();
  setups = new Map<string, ApiSetupIntent>();
  people = new Map<string, ApiCustomer>();
  methods = new Map<string, ApiPaymentMethod>();
  made: ApiRefund[] = [];
  /** What an off-session charge does: return a status or throw. Default: succeeds. */
  offSession: (params: Row) => string = () => "succeeded";
  /**
   * What the bank says when a saved card is confirmed with the customer present: a status
   * (`succeeded`, `requires_action` = 3-D Secure, `processing`) or a thrown card error. Default: succeeds.
   */
  onSession: (paymentMethod: string, intentId: string) => string = () => "succeeded";
  /** Errors to throw from the next calls of an operation, in order. */
  failures: Record<string, unknown[]> = {};
  private idem = new Map<string, { params: string; result: unknown; error?: unknown }>();
  private n = 0;
  /** The real SDK's signature check, so webhook tests verify real signatures. */
  real!: { constructEvent: StripeApi["webhooks"]["constructEvent"]; generateTestHeaderString(o: { payload: string; secret: string }): string };

  private async run<T>(op: string, params: unknown, opts: RequestOpts | undefined, make: () => T): Promise<T> {
    this.calls.push({ op, params: clone(params ?? null), opts });
    if (op === "paymentIntents.create" || op === "setupIntents.create") {
      // What the real API (2026-11-18.endive) answers 400 to. A request like this must fail the tests.
      const sent = (params ?? {}) as Row;
      if ("payment_method_types" in sent) throw stripeError("StripeInvalidRequestError", "payment_method_types_no_longer_supported", "removed", { statusCode: 400 });
      const clash = ["automatic_payment_methods", "excluded_payment_method_types", "payment_method_configuration"].find((k) => k in sent);
      if ("allowed_payment_method_types" in sent && clash) throw stripeError("StripeInvalidRequestError", "parameters_exclusive", "exclusive", { statusCode: 400 });
      // Without a card-only list, redirect methods are eligible and a server-side confirm needs a return_url.
      if (sent.confirm && !("allowed_payment_method_types" in sent) && !sent.off_session && !sent.return_url)
        throw stripeError("StripeInvalidRequestError", "parameter_missing", "return_url", { statusCode: 400 });
    }
    if (op === "paymentIntents.create" && typeof (params as Row | null)?.payment_method === "string") {
      // The real API refuses a payment method that does not exist or is not attached to the intent's customer.
      const sent = params as Row;
      const pm = this.methods.get(sent.payment_method as string) as (ApiPaymentMethod & { customer?: string | null }) | undefined;
      if (!pm) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such PaymentMethod", { statusCode: 400 });
      if (!pm.customer || pm.customer !== sent.customer) throw stripeError("StripeInvalidRequestError", "payment_method_unexpected_state", "The payment method is not attached to this customer", { statusCode: 400 });
    }
    const queued = this.failures[op]?.shift();
    if (queued) throw queued;
    const key = opts?.idempotencyKey;
    if (!key) return clone(make());
    const hit = this.idem.get(key);
    const sent = JSON.stringify(params);
    if (hit) {
      if (hit.params !== sent) throw stripeError("StripeIdempotencyError", "", "Keys for idempotent requests can only be used with the same parameters", { statusCode: 400 });
      if (hit.error) throw hit.error; // Stripe replays the first answer, errors included
      return clone(hit.result as T); // the stored first answer, however stale
    }
    try {
      const result = make();
      this.idem.set(key, { params: sent, result: clone(result) });
      return clone(result);
    } catch (e) {
      // A card error means the endpoint ran: that answer is stored under the key too.
      if ((e as { type?: string }).type === "StripeCardError") this.idem.set(key, { params: sent, result: null, error: e });
      throw e;
    }
  }
  count = (op: string) => this.calls.filter((c) => c.op === op).length;
  last = (op: string) => this.calls.filter((c) => c.op === op).at(-1);

  customers = {
    create: (params: Row, opts?: RequestOpts) =>
      this.run("customers.create", params, opts, () => {
        const c: ApiCustomer = { id: `cus_${++this.n}`, invoice_settings: { default_payment_method: null } };
        this.people.set(c.id, c);
        return c;
      }),
    retrieve: (id: string, _p?: Row, opts?: RequestOpts) =>
      this.run("customers.retrieve", id, opts, () => {
        const c = this.people.get(id);
        if (!c) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such customer", { statusCode: 404 });
        return c;
      }),
    update: (id: string, params: { invoice_settings: { default_payment_method: string } }, opts?: RequestOpts) =>
      this.run("customers.update", { id, ...params }, opts, () => {
        const c = this.people.get(id);
        if (!c) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such customer", { statusCode: 404 });
        // The real API answers 400 when the payment method is not attached to this customer.
        const pm = this.methods.get(params.invoice_settings.default_payment_method) as (ApiPaymentMethod & { customer?: string | null }) | undefined;
        if (!pm || pm.customer !== id) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such PaymentMethod", { statusCode: 400 });
        c.invoice_settings = { default_payment_method: params.invoice_settings.default_payment_method };
        return c;
      }),
  };
  paymentIntents = {
    create: (params: Row, opts?: RequestOpts) =>
      this.run("paymentIntents.create", params, opts, () => {
        const id = `pi_${++this.n}`;
        const pi: ApiPaymentIntent = {
          id,
          status: "requires_payment_method",
          amount: params.amount as number,
          amount_received: 0,
          client_secret: `${id}_secret_x`,
          customer: params.customer as string,
          metadata: (params.metadata as Record<string, string>) ?? {},
          payment_method: (params.payment_method as string) ?? null,
        };
        if (params.confirm) {
          try {
            const status = this.offSession(params); // may throw a card error
            pi.status = status;
            if (status === "succeeded") pi.amount_received = pi.amount;
          } catch (e) {
            // As in Stripe: the failed attempt leaves a PaymentIntent behind, named on the error.
            const err = e as { code?: string; message?: string; payment_intent?: { id: string } };
            pi.last_payment_error = { code: err.code ?? null, message: err.message ?? null };
            this.intents.set(id, pi);
            if (err.payment_intent === undefined) err.payment_intent = { id };
            throw e;
          }
        }
        this.intents.set(id, pi);
        return pi;
      }),
    list: (params: { customer: string; limit: number }, opts?: RequestOpts) =>
      this.run("paymentIntents.list", params, opts, () => ({
        data: [...this.intents.values()].filter((pi) => pi.customer === params.customer).reverse().slice(0, params.limit),
      })),
    retrieve: (id: string, params?: { expand: string[] }, opts?: RequestOpts) =>
      this.run("paymentIntents.retrieve", id, opts, () => {
        const pi = this.intents.get(id);
        if (!pi) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such payment_intent", { statusCode: 404 });
        const pm = typeof pi.payment_method === "string" && params?.expand?.includes("payment_method") ? this.methods.get(pi.payment_method) : null;
        return { ...pi, payment_method: pm ?? pi.payment_method };
      }),
    cancel: (id: string, _p?: Row, opts?: RequestOpts) =>
      this.run("paymentIntents.cancel", id, opts, () => {
        const pi = this.intents.get(id);
        if (!pi || pi.status === "succeeded" || pi.status === "processing") throw stripeError("StripeInvalidRequestError", "payment_intent_unexpected_state", "cannot cancel", { statusCode: 400 });
        pi.status = "canceled";
        return pi;
      }),
    confirm: (id: string, params: Row, opts?: RequestOpts) =>
      this.run("paymentIntents.confirm", { id, ...params }, opts, () => this.confirmSaved(this.intents.get(id), params, "payment_intent")),
  };
  setupIntents = {
    create: (params: Row, opts?: RequestOpts) =>
      this.run("setupIntents.create", params, opts, () => {
        const id = `seti_${++this.n}`;
        const si: ApiSetupIntent = {
          id,
          status: "requires_payment_method",
          client_secret: `${id}_secret_x`,
          customer: params.customer as string,
          metadata: (params.metadata as Record<string, string>) ?? {},
          payment_method: null,
        };
        this.setups.set(id, si);
        return si;
      }),
    retrieve: (id: string, params?: { expand: string[] }, opts?: RequestOpts) =>
      this.run("setupIntents.retrieve", id, opts, () => {
        const si = this.setups.get(id);
        if (!si) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such setup_intent", { statusCode: 404 });
        const pm = typeof si.payment_method === "string" && params?.expand?.includes("payment_method") ? this.methods.get(si.payment_method) : null;
        return { ...si, payment_method: pm ?? si.payment_method };
      }),
    cancel: (id: string, _p?: Row, opts?: RequestOpts) =>
      this.run("setupIntents.cancel", id, opts, () => {
        const si = this.setups.get(id);
        if (!si || si.status === "succeeded") throw stripeError("StripeInvalidRequestError", "setup_intent_unexpected_state", "cannot cancel", { statusCode: 400 });
        si.status = "canceled";
        return si;
      }),
    confirm: (id: string, params: Row, opts?: RequestOpts) =>
      this.run("setupIntents.confirm", { id, ...params }, opts, () => this.confirmSaved(this.setups.get(id), params, "setup_intent")),
  };
  paymentMethods = {
    // Attached to that customer only, newest first, at most `limit`.
    list: (params: { customer: string; limit: number }, opts?: RequestOpts) =>
      this.run("paymentMethods.list", params, opts, () => {
        if (!this.people.has(params.customer)) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such customer", { statusCode: 400 });
        return { data: [...this.methods.values()].filter((m) => (m as unknown as Row).customer === params.customer).reverse().slice(0, params.limit) };
      }),
    detach: (id: string, _p?: Row, opts?: RequestOpts) =>
      this.run("paymentMethods.detach", id, opts, () => {
        const pm = this.methods.get(id) as (ApiPaymentMethod & { customer?: string | null }) | undefined;
        if (!pm) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such PaymentMethod", { statusCode: 404 });
        if (!pm.customer) throw stripeError("StripeInvalidRequestError", "payment_method_unexpected_state", "not attached to a customer", { statusCode: 400 });
        // Stripe also forgets it as the customer's default.
        const owner = this.people.get(pm.customer);
        if (owner?.invoice_settings?.default_payment_method === id) owner.invoice_settings = { default_payment_method: null };
        pm.customer = null;
        return pm;
      }),
  };

  /**
   * `POST /v1/payment_intents/:id/confirm` (and the SetupIntent twin) with a saved payment method,
   * as the real API treats it: only an intent still waiting for payment can be confirmed, only
   * with a payment method attached to the intent's own customer, and a bank check can only be
   * handed to Stripe.js (`use_stripe_sdk`) or a `return_url`.
   */
  private confirmSaved<T extends ApiPaymentIntent | ApiSetupIntent>(intent: T | undefined, params: Row, name: string): T {
    const bad = (code: string, message: string, statusCode = 400) => stripeError("StripeInvalidRequestError", code, message, { statusCode });
    if (!intent) throw bad("resource_missing", `No such ${name}`, 404);
    if ("off_session" in params || "confirm" in params) throw bad("parameter_unknown", "not a confirm parameter");
    if (!["requires_payment_method", "requires_confirmation", "requires_action"].includes(intent.status)) throw bad(`${name}_unexpected_state`, "cannot confirm");
    const pm = this.methods.get(String(params.payment_method)) as (ApiPaymentMethod & { customer?: string | null }) | undefined;
    if (!pm) throw bad("resource_missing", "No such PaymentMethod");
    if (!pm.customer || pm.customer !== intent.customer) throw bad("payment_method_unexpected_state", "The payment method does not belong to this customer");
    let status: string;
    try {
      status = this.onSession(pm.id, intent.id);
    } catch (e) {
      // A decline: the intent goes back to waiting for a payment method and remembers why.
      const err = e as { code?: string; message?: string; payment_intent?: { id: string } };
      intent.status = "requires_payment_method";
      intent.payment_method = null;
      intent.next_action = null;
      if (name === "payment_intent") {
        (intent as ApiPaymentIntent).last_payment_error = { code: err.code ?? null, message: err.message ?? null };
        if (err.payment_intent === undefined) err.payment_intent = { id: intent.id };
      }
      throw e;
    }
    if (status === "requires_action" && !params.use_stripe_sdk && !params.return_url) throw bad("parameter_missing", "return_url");
    intent.status = status;
    intent.payment_method = pm.id;
    intent.next_action = status === "requires_action" ? { type: params.use_stripe_sdk ? "use_stripe_sdk" : "redirect_to_url" } : null;
    if (name === "payment_intent" && status === "succeeded") {
      (intent as ApiPaymentIntent).amount_received = (intent as ApiPaymentIntent).amount;
      (intent as ApiPaymentIntent).latest_charge = { amount_refunded: 0, refunded: false };
    }
    return intent;
  }
  /** The customer finished (or failed) the bank's check that `stripe.handleNextAction` showed. */
  authenticate(intentId: string, ok = true) {
    const setup = intentId.startsWith("seti_");
    const intent = setup ? this.setups.get(intentId)! : this.intents.get(intentId)!;
    if (intent.status !== "requires_action") throw new Error("nothing to authenticate");
    intent.next_action = null;
    if (!ok) {
      intent.status = "requires_payment_method";
      intent.payment_method = null;
      if (!setup) (intent as ApiPaymentIntent).last_payment_error = { code: "payment_intent_authentication_failure", message: "We are unable to authenticate your payment method." };
      return;
    }
    intent.status = "succeeded";
    if (!setup) {
      (intent as ApiPaymentIntent).amount_received = (intent as ApiPaymentIntent).amount;
      (intent as ApiPaymentIntent).latest_charge = { amount_refunded: 0, refunded: false };
    }
  }
  refunds = {
    create: (params: { payment_intent: string; amount: number }, opts?: RequestOpts) =>
      this.run("refunds.create", params, opts, () => {
        const pi = this.intents.get(params.payment_intent);
        if (!pi) throw stripeError("StripeInvalidRequestError", "resource_missing", "No such payment_intent", { statusCode: 404 });
        const charge = (typeof pi.latest_charge === "object" && pi.latest_charge) || { amount_refunded: 0, refunded: false };
        if (charge.refunded) throw stripeError("StripeInvalidRequestError", "charge_already_refunded", "already refunded", { statusCode: 400 });
        charge.amount_refunded = (charge.amount_refunded ?? 0) + params.amount;
        charge.refunded = charge.amount_refunded >= pi.amount;
        pi.latest_charge = charge;
        const refund = { id: `re_${++this.n}`, status: "succeeded", payment_intent: pi.id };
        this.made.push(refund);
        return refund;
      }),
    list: (params: { payment_intent: string }, opts?: RequestOpts) =>
      this.run("refunds.list", params, opts, () => ({ data: this.made.filter((r) => (r as unknown as Row).payment_intent === params.payment_intent).slice(0, 1) })),
  };
  webhooks = {
    constructEvent: (payload: string, header: string, secret: string) => this.real.constructEvent(payload, header, secret),
  };

  /** What Stripe does when the browser confirms: the card is attached and the intent moves on. */
  confirm(intentId: string, status = "succeeded", card: ApiPaymentMethod["card"] = { brand: "visa", last4: "4242" }) {
    const setup = intentId.startsWith("seti_");
    const intent = setup ? this.setups.get(intentId)! : this.intents.get(intentId)!;
    const pm = { id: `pm_${++this.n}`, card, customer: intent.customer };
    this.methods.set(pm.id, pm);
    intent.status = status;
    intent.payment_method = pm.id;
    if (!setup && status === "succeeded") {
      (intent as ApiPaymentIntent).amount_received = (intent as ApiPaymentIntent).amount;
      (intent as ApiPaymentIntent).latest_charge = { amount_refunded: 0, refunded: false };
    }
    return pm.id;
  }
  /** A customer with a saved default card, as left behind by an earlier checkout. */
  customerWithCard(id = "cus_saved", card: ApiPaymentMethod["card"] = { brand: "visa", last4: "4242" }) {
    const pm = { id: `pm_${++this.n}`, card, customer: id };
    this.methods.set(pm.id, pm);
    this.people.set(id, { id, invoice_settings: { default_payment_method: pm.id } });
    return { customer: id, paymentMethod: pm.id };
  }
  /** One more card attached to a customer (not the default). */
  attach(customer: string, card: ApiPaymentMethod["card"] = { brand: "mastercard", last4: "4444" }) {
    const pm = { id: `pm_${++this.n}`, card, customer };
    this.methods.set(pm.id, pm);
    return pm.id;
  }
  /** Ids of the cards Stripe still has attached to the customer. */
  attached = (customer: string) => [...this.methods.values()].filter((m) => (m as unknown as Row).customer === customer).map((m) => m.id);
  /** A signed webhook request body + header, exactly as Stripe would send it. */
  signed(event: Row, secret: string = SECRETS.webhook) {
    const payload = JSON.stringify(event);
    return { payload, header: this.real.generateTestHeaderString({ payload, secret }) };
  }
}

interface Session {
  /** As stored when a finalize closed the session (replayed to later callers). */
  fail?: { status: string; reason: string; refund_task_id: string | null };
  user: string;
  status: "open" | "paid" | "booked" | "expired" | "failed";
  depositCents: number;
  intentId: string | null;
  superseded: string[];
  jobId: string | null;
  payload: Row;
}
export interface Task {
  task_id: string;
  kind: "balance" | "deposit_visit" | "refund" | "tip" | "cancel_fee";
  job_id: string | null;
  customer_id: string | null;
  amount_cents: number;
  currency: string;
  stripe_customer_id: string | null;
  payment_intent_id: string | null;
  attempt: number;
  idempotency_key: string;
  status: "queued" | "processing" | "done" | "failed" | "retry";
  result?: Row;
}

/** `private.clean_brand`. */
const cleanBrand = (v: unknown): string | null =>
  (typeof v === "string" ? v : "")
    .toLowerCase()
    .replace(/[^a-z0-9_ ]/g, "")
    .trim()
    .slice(0, 20) || null;

const raise = (message: string, code = "P0001", details: string | null = null) => ({ data: null, error: { code, message, details } });

export class FakeDb {
  /** What the database would quote for the next prepare/finalize, in cents. */
  totalCents = 18000;
  depositCents = 4500;
  /** `app_settings`: what `pay_customer` reports. */
  mode: "simulated" | "stripe" = "stripe";
  live = true;
  /** True: `pay_finalize_checkout` fails with an internal error (the database died mid-way). */
  finalizeBroken = false;
  /** A user-facing `raise exception` from finalize (e.g. the session vanished). */
  finalizeRaises: string | null = null;
  /** What `pay_clear_card` refuses with (CS010), when set: a clean booked, a payment in progress, an active plan… */
  clearRefusal: string | null = null;
  /** What `pay_queue_balance_retry` refuses with, when set. */
  retryRefusal: string | null = null;
  /** Whether `pay_checkout` already returns `superseded_intent_ids` (the database is adding it). */
  reportsSuperseded = true;
  /** What the booking is refused with at finalize when `priceMoved` (the database's `sqlerrm`). */
  refusal = "Your quote changed. Review the updated estimate before confirming.";
  /** True: the price has moved since the customer paid. */
  priceMoved = false;
  sessions = new Map<string, Session>();
  stripeCustomers = new Map<string, string>();
  cards = new Map<string, Row>();
  tasks: Task[] = [];
  events = new Set<string>();
  /** intent id → balance / visit payment row. */
  payments = new Map<string, { status: string; task_id: string | null }>();
  jobs: { id: string; request: string; amountCents: number; intent: string; brand: unknown; last4: unknown }[] = [];
  retryable = new Map<string, string>();
  /** Owner alerts written by pay_alert_owner, in order. */
  alerts: { kind: string; intent: string | null; amountCents: number | null }[] = [];
  calls: { fn: string; args: Row }[] = [];
  /** Functions that fail with an internal (non-user) error. */
  broken = new Set<string>();
  /** Functions the database does not have yet (migration not applied): PostgREST answers PGRST202. */
  missing = new Set<string>();
  /** Called at the start of every rpc — lets a test advance a clock or interleave work. */
  onCall: (fn: string) => void = () => {};
  private n = 0;
  uuid = () => `${String(++this.n).padStart(8, "0")}-0000-4000-8000-000000000000`;
  count = (fn: string) => this.calls.filter((c) => c.fn === fn).length;
  last = (fn: string) => this.calls.filter((c) => c.fn === fn).at(-1)?.args;

  queue(task: Partial<Task> & Pick<Task, "kind">): Task {
    const id = this.uuid();
    const full: Task = {
      task_id: id,
      job_id: this.uuid(),
      customer_id: ALEX,
      amount_cents: 13500,
      currency: "usd",
      stripe_customer_id: "cus_saved",
      payment_intent_id: null,
      attempt: 1,
      idempotency_key: task.kind === "refund" ? `refund:${id}` : `task:${id}:1`,
      status: "queued",
      ...task,
    };
    this.tasks.push(full);
    return full;
  }

  rpc = async (fn: string, args: Row): Promise<{ data: unknown; error: { code: string; message: string; details?: string | null } | null }> => {
    this.calls.push({ fn, args: clone(args) });
    this.onCall(fn);
    // Internal errors carry things that must never reach a customer or a log line.
    if (this.broken.has(fn)) return { data: null, error: { code: "XX000", message: `boom ${SECRETS.service} alex@example.com` } };
    const handler = (this.fns as Record<string, (a: Row) => { data: unknown; error: unknown }>)[fn];
    if (!handler || this.missing.has(fn)) return { data: null, error: { code: "PGRST202", message: `Could not find the function public.${fn}` } };
    return clone(handler(args)) as never;
  };

  private fns = {
    // The four checkout functions below follow supabase/migrations/20261201000019_pilot_payments.sql
    // branch for branch; a difference between this fake and that SQL is a bug in the fake.
    pay_prepare_checkout: (a: Row) => {
      const rid = a.p_request_id as string;
      const payload = a.p_payload as Row;
      const s = this.sessions.get(rid);
      if (s && s.user !== a.p_user) return raise("Checkout not found");
      if (s?.status === "booked" && s.jobId) return { data: { status: "booked", request_id: rid, job_id: s.jobId }, error: null };
      if (s && (s.status === "failed" || s.status === "booked" || s.status === "paid"))
        return raise("This checkout has ended. Review your booking and try again.", "CS006");
      if (payload.consent !== true) return raise("Please authorise the card to continue");
      // The dry-run booking: a moved price is CS001, and nothing (not even a new session row) is kept.
      if (Math.round((payload.p_expected_deposit as number) * 100) !== this.depositCents)
        return raise("Your quote changed. Review the updated estimate before confirming.", "CS001");
      const next: Session = s ?? { user: a.p_user as string, status: "open", depositCents: this.depositCents, intentId: null, superseded: [], jobId: null, payload };
      // An intent made for a different amount is never reused.
      let superseded: string | null = null;
      if (next.intentId && next.depositCents !== this.depositCents) {
        superseded = next.intentId;
        next.superseded.push(next.intentId);
        next.intentId = null;
      }
      next.depositCents = this.depositCents;
      next.payload = payload;
      next.status = "open"; // also re-opens an expired session
      this.sessions.set(rid, next);
      return {
        data: {
          status: "open",
          request_id: rid,
          quote: { total: this.totalCents / 100, deposit: this.depositCents / 100, crew_payout: 80 },
          total: this.totalCents / 100,
          deposit: this.depositCents / 100,
          total_cents: this.totalCents,
          deposit_cents: this.depositCents,
          intent_type: this.depositCents > 0 ? "payment" : "setup",
          stripe_customer_id: this.stripeCustomers.get(a.p_user as string) ?? null,
          stripe_payment_intent_id: next.intentId,
          superseded_intent_id: superseded,
          email: "alex@example.com",
          full_name: "Alex Rivera",
        },
        error: null,
      };
    },
    pay_attach_checkout_intent: (a: Row) => {
      const s = this.sessions.get(a.p_request_id as string);
      if (!s || s.user !== a.p_user || s.status !== "open") return raise("Checkout not found");
      const stored = this.stripeCustomers.get(s.user);
      if (stored && stored !== a.p_stripe_customer_id) return raise("Your payment details changed. Please try again.", "CS007");
      this.stripeCustomers.set(s.user, a.p_stripe_customer_id as string);
      if (s.intentId !== a.p_intent_id) {
        const elsewhere = [...this.sessions.values()].some((o) => o.intentId === a.p_intent_id) || this.payments.has(a.p_intent_id as string);
        if (s.superseded.includes(a.p_intent_id as string) || elsewhere) return raise("This payment belongs to another checkout");
        if (s.intentId) s.superseded.push(s.intentId);
        s.intentId = a.p_intent_id as string;
      }
      return { data: null, error: null };
    },
    pay_checkout: (a: Row) => {
      const s = this.sessions.get(a.p_request_id as string);
      if (!s || s.user !== a.p_user) return { data: null, error: null };
      return {
        data: {
          status: s.status,
          job_id: s.jobId,
          stripe_payment_intent_id: s.intentId,
          deposit_cents: s.depositCents,
          ...(this.reportsSuperseded ? { superseded_intent_ids: s.superseded } : {}),
        },
        error: null,
      };
    },
    pay_mark_checkout_paid: (a: Row) => {
      const s = this.sessions.get(a.p_request_id as string);
      if (s && s.intentId === a.p_intent_id && (s.status === "open" || s.status === "expired")) s.status = "paid";
      return { data: null, error: null };
    },
    pay_finalize_checkout: (a: Row) => {
      if (this.finalizeBroken) return { data: null, error: { code: "XX000", message: `boom ${SECRETS.service}` } };
      const s = this.sessions.get(a.p_request_id as string);
      if (this.finalizeRaises) return raise(this.finalizeRaises);
      if (!s) return raise("Checkout not found");
      const amount = a.p_amount_cents as number;
      const intent = a.p_intent_id as string;
      // private.refund_unbooked: nothing for a zero amount; one refund task per intent, ever.
      const refundUnbooked = (): string | null => {
        if (amount <= 0) return null;
        const existing = this.tasks.find((t) => t.kind === "refund" && t.job_id === null && t.payment_intent_id === intent);
        return (existing ?? this.queue({ kind: "refund", job_id: null, amount_cents: amount, payment_intent_id: intent, idempotency_key: `refund:checkout:${intent}` })).task_id;
      };
      if (s.intentId !== intent) {
        // An earlier intent of this checkout that was paid anyway: refund it and leave the session
        // (and its current intent) exactly as it is. Anything else is not this checkout's to touch.
        if (!s.superseded.includes(intent)) return raise("This payment does not belong to this checkout");
        return { data: { job_id: null, status: "amount_mismatch", reason: "This payment was replaced by a newer one", refund_task_id: refundUnbooked() }, error: null };
      }
      if (s.status === "booked" && s.jobId) return { data: { job_id: s.jobId, status: "booked", reason: null, refund_task_id: null }, error: null };
      if (s.status === "failed") return { data: { job_id: null, ...(s.fail ?? { status: "quote_changed", reason: null, refund_task_id: null }) }, error: null };
      if (s.status === "booked") return raise("Checkout not found"); // its job was deleted
      let fail: { status: string; reason: string } | null = null;
      if (amount !== s.depositCents) fail = { status: "amount_mismatch", reason: "The amount paid does not match the deposit" };
      else if (this.priceMoved) fail = { status: "quote_changed", reason: this.refusal };
      if (fail) {
        s.status = "failed";
        s.fail = { ...fail, refund_task_id: refundUnbooked() };
        return { data: { job_id: null, ...s.fail }, error: null };
      }
      s.status = "booked";
      s.jobId = this.uuid();
      // `update profiles set card_brand = coalesce(v_brand, card_brand), card_last4 = coalesce(v_last4, card_last4), card_consent_at = …`
      // — only here, when the booking is made; a replayed finalize never rewrites the label.
      const had = this.cards.get(s.user) ?? {};
      const last4 = typeof a.p_card_last4 === "string" && /^\d{4}$/.test(a.p_card_last4) ? a.p_card_last4 : null;
      this.cards.set(s.user, { brand: cleanBrand(a.p_card_brand) ?? had.brand ?? null, last4: last4 ?? had.last4 ?? null, consent: true });
      this.jobs.push({ id: s.jobId, request: a.p_request_id as string, amountCents: amount, intent, brand: a.p_card_brand, last4: a.p_card_last4 });
      return { data: { job_id: s.jobId, status: "booked", reason: null, refund_task_id: null }, error: null };
    },
    pay_claim_payment_tasks: (a: Row) => {
      const due = this.tasks.filter((t) => t.status === "queued").slice(0, a.p_limit as number);
      due.forEach((t) => (t.status = "processing"));
      return { data: due.map((t) => ({ ...t, status: undefined, result: undefined })), error: null };
    },
    pay_complete_payment_task: (a: Row) => {
      const t = this.tasks.find((x) => x.task_id === a.p_task_id);
      if (t && t.status !== "done") {
        t.status = a.p_ok ? "done" : a.p_retryable ? "retry" : "failed";
        t.result = { ok: a.p_ok, reference: a.p_intent_or_refund_id, error: a.p_error, retryable: a.p_retryable };
      }
      return { data: null, error: null };
    },
    pay_record_stripe_event: (a: Row) => {
      const fresh = !this.events.has(a.p_id as string);
      this.events.add(a.p_id as string);
      return { data: fresh, error: null };
    },
    pay_forget_stripe_event: (a: Row) => (this.events.delete(a.p_id as string), { data: null, error: null }),
    pay_payment_by_intent: (a: Row) => {
      for (const [rid, s] of this.sessions)
        if (s.intentId === a.p_intent_id || s.superseded.includes(a.p_intent_id as string))
          return { data: { type: "checkout", request_id: rid, user_id: s.user, status: s.status, job_id: s.jobId, deposit_cents: s.depositCents, superseded: s.intentId !== a.p_intent_id }, error: null };
      const p = this.payments.get(a.p_intent_id as string);
      return { data: p ? { type: "payment", ...p } : null, error: null };
    },
    pay_mark_intent_result: (a: Row) => {
      const p = this.payments.get(a.p_intent_id as string);
      if (p && p.status !== "succeeded") p.status = a.p_ok ? "succeeded" : "failed";
      return { data: null, error: null };
    },
    pay_customer: (a: Row) => ({
      data:
        a.p_user === ALEX || a.p_user === BLAKE
          ? {
              user_id: a.p_user,
              email: "alex@example.com",
              full_name: "Alex Rivera",
              stripe_customer_id: this.stripeCustomers.get(a.p_user as string) ?? null,
              card_brand: this.cards.get(a.p_user as string)?.brand ?? null,
              card_last4: this.cards.get(a.p_user as string)?.last4 ?? null,
              payments_mode: this.mode,
              live: this.live,
            }
          : null,
      error: null,
    }),
    pay_set_customer: (a: Row) => {
      if (!this.stripeCustomers.has(a.p_user as string)) this.stripeCustomers.set(a.p_user as string, a.p_stripe_customer_id as string);
      return { data: this.stripeCustomers.get(a.p_user as string), error: null };
    },
    // `card_brand = coalesce(private.clean_brand(p_brand), 'card')`; consent is only ever added here, never taken away.
    pay_set_card: (a: Row) => (
      this.cards.set(a.p_user as string, { brand: cleanBrand(a.p_brand) ?? "card", last4: a.p_last4, consent: a.p_consent === true || this.cards.get(a.p_user as string)?.consent === true }),
      { data: null, error: null }
    ),
    // Follows supabase/migrations/20261203000020_polish.sql: every refusal is CS010 and changes
    // nothing; otherwise the label and consent go, the Stripe customer id stays, and the call
    // is repeatable (`cleared: false` the second time, same customer id).
    pay_clear_card: (a: Row) => {
      if (a.p_user !== ALEX && a.p_user !== BLAKE) return raise("Account not found");
      if ([...this.sessions.values()].some((s) => s.user === a.p_user && s.status === "paid") || this.tasks.some((t) => t.customer_id === a.p_user && (t.status === "queued" || t.status === "processing")))
        return raise("A payment is in progress. You can remove your card once it has finished.", "CS010");
      if (this.clearRefusal) return raise(this.clearRefusal, "CS010");
      const had = this.cards.get(a.p_user as string);
      this.cards.delete(a.p_user as string);
      return {
        data: { stripe_customer_id: this.stripeCustomers.get(a.p_user as string) ?? null, cleared: !!had, card_brand: had?.brand ?? null, card_last4: had?.last4 ?? null },
        error: null,
      };
    },
    // Follows supabase/migrations/20261203000021_payment_alerts.sql: an unknown kind writes nothing.
    pay_alert_owner: (a: Row) => {
      if (a.p_kind !== "dispute" && a.p_kind !== "refund_failed") return { data: 0, error: null };
      this.alerts.push({ kind: a.p_kind, intent: (a.p_intent_id as string | null) ?? null, amountCents: (a.p_amount_cents as number | null) ?? null });
      return { data: 1, error: null };
    },
    pay_queue_balance_retry: (a: Row) => {
      if (this.retryRefusal) return raise(this.retryRefusal);
      const owner = this.retryable.get(a.p_job_id as string);
      if (owner === undefined) return raise("Nothing to retry");
      if (owner !== a.p_user) return raise("Not your job");
      this.queue({ kind: "balance", job_id: a.p_job_id as string });
      return { data: null, error: null };
    },
  };
}

interface World {
  stripe: FakeStripe;
  db: FakeDb;
  responses: string[];
  stripeConfig: Row;
}
// On globalThis so the test file and the freshly re-imported route modules share one world.
const shared = globalThis as { __paymentsWorld?: World };
export const world: World = (shared.__paymentsWorld ??= { stripe: new FakeStripe(), db: new FakeDb(), responses: [], stripeConfig: {} });

/** A route module with fresh module state (rate limiter, token cache). */
export async function fresh<T>(importer: () => Promise<T>): Promise<T> {
  vi.resetModules();
  return importer();
}

/** `vi.mock("stripe", …)` factory: `new Stripe(key, config)` hands back the fake. */
export async function stripeModule() {
  const actual = await vi.importActual<typeof import("stripe")>("stripe");
  const real = new actual.default("sk_test_offline").webhooks;
  return {
    default: class {
      constructor(key: string, config: Row) {
        world.stripe.key = key;
        world.stripe.real = real as unknown as FakeStripe["real"];
        world.stripeConfig = config;
        return world.stripe;
      }
    },
  };
}

/** `vi.mock("@supabase/supabase-js", …)` factory: the service-role key gets the database, anything else only auth. */
export function supabaseModule() {
  return {
    createClient: (_url: string, key: string) => ({
      rpc: (fn: string, args: Row) => {
        if (key !== SECRETS.service) throw new Error("payment functions called without the service-role key");
        return world.db.rpc(fn, args);
      },
      auth: {
        // "good-<user id>" is a valid session for that user; everything else is rejected.
        getUser: async (token: string) =>
          token.startsWith("good-") ? { data: { user: { id: token.slice(5) } }, error: null } : { data: { user: null }, error: new Error("bad jwt") },
      },
    }),
  };
}

/** Fresh fakes, full configuration, silent console. Call in `beforeEach`. */
export function resetWorld() {
  world.stripe = new FakeStripe();
  world.db = new FakeDb();
  world.responses = [];
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", SECRETS.service);
  vi.stubEnv("STRIPE_SECRET_KEY", SECRETS.stripe);
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", SECRETS.webhook);
  vi.stubEnv("PAYMENTS_SECRET", SECRETS.payments);
  vi.stubEnv("GEOCODE_SIGNING_SECRET", SECRETS.signing);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
}

type Handler = (request: Request) => Promise<Response>;
/** Calls a route as a signed-in user and remembers the response text for the leak check. */
export async function post(handler: Handler, body: unknown, opts: { user?: string | null; headers?: Record<string, string>; raw?: string } = {}) {
  const user = opts.user === undefined ? ALEX : opts.user;
  const res = await handler(
    new Request("http://localhost/api/x", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(user ? { Authorization: `Bearer good-${user}` } : {}), ...opts.headers },
      body: opts.raw ?? JSON.stringify(body),
    }),
  );
  const text = await res.text();
  world.responses.push(text);
  return { status: res.status, headers: res.headers, text, json: (text ? JSON.parse(text) : null) as Record<string, never> };
}

/** Every response body and every log line of the test, checked for secrets and personal data. */
export function leaks(): string[] {
  const logged = [console.error, console.log, console.warn].map((f) => JSON.stringify(vi.mocked(f).mock.calls)).join("\n");
  const said = world.responses.join("\n");
  return PRIVATE.filter((p) => logged.includes(p) || (said.includes(p) && p !== "410 East Cross Street"));
}

export const locationToken = (now = Date.now(), secret: string = SECRETS.signing) => signLocation(PLACE, secret, now);

export function startBody(over: Row = {}, booking: Row = {}) {
  return {
    request_id: REQUEST,
    consent: true,
    location_token: locationToken(),
    booking: {
      expected_total: 180,
      expected_deposit: 45,
      expected_cancel_hours: 24,
      booking_type: "one_time",
      tier: "standard",
      sqft: 1400,
      bedrooms: 3,
      bathrooms: 2,
      flooring: ["hardwood"],
      condition: "moderate",
      scheduled_window: "2026-12-05T14:00:00.000Z",
      scheduled_end: "2026-12-05T17:00:00.000Z",
      layout_notes: null,
      rooms: [{ room_name: "Kitchen", room_type: "kitchen", customer_note: "", customer_photo_url: "u/1.jpg" }],
      plan: null,
      ...booking,
    },
    ...over,
  };
}
