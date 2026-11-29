import Stripe from "stripe";

/** Pinned so a Stripe-side default change can never alter behaviour; matches the SDK's own types. */
export const STRIPE_API_VERSION = "2026-11-18.endive";

type Metadata = Record<string, string>;
export interface RequestOpts {
  idempotencyKey?: string;
  timeout?: number;
  maxNetworkRetries?: number;
}
export interface ApiCard {
  brand?: string | null;
  last4?: string | null;
}
export interface ApiPaymentMethod {
  id: string;
  card?: ApiCard | null;
}
export interface ApiCharge {
  amount_refunded?: number | null;
  refunded?: boolean | null;
}
export interface ApiPaymentIntent {
  id: string;
  status: string;
  amount: number;
  amount_received?: number | null;
  client_secret?: string | null;
  customer?: string | { id: string } | null;
  metadata?: Metadata | null;
  payment_method?: string | ApiPaymentMethod | null;
  latest_charge?: string | ApiCharge | null;
  last_payment_error?: { code?: string | null; message?: string | null } | null;
}
export interface ApiSetupIntent {
  id: string;
  status: string;
  client_secret?: string | null;
  customer?: string | { id: string } | null;
  metadata?: Metadata | null;
  payment_method?: string | ApiPaymentMethod | null;
}
export interface ApiCustomer {
  id: string;
  deleted?: boolean | void;
  invoice_settings?: { default_payment_method?: string | { id: string } | null } | null;
}
export interface ApiRefund {
  id: string;
  status?: string | null;
}
export interface ApiEvent {
  id: string;
  type: string;
  data: { object: unknown };
}

/**
 * The slice of the Stripe SDK the app uses. Production code only ever talks to Stripe through this
 * interface, so the tests' hand-written fake is a complete stand-in.
 */
export interface StripeApi {
  customers: {
    create(params: { email?: string; name?: string; metadata: Metadata }, opts?: RequestOpts): Promise<ApiCustomer>;
    retrieve(id: string, params?: Record<string, never>, opts?: RequestOpts): Promise<ApiCustomer>;
    update(id: string, params: { invoice_settings: { default_payment_method: string } }, opts?: RequestOpts): Promise<ApiCustomer>;
  };
  paymentIntents: {
    create(
      params: {
        amount: number;
        currency: string;
        customer: string;
        metadata: Metadata;
        /** Cards only. Mutually exclusive with `automatic_payment_methods` (and friends): never send both. */
        allowed_payment_method_types: ["card"];
        setup_future_usage?: "off_session";
        payment_method?: string;
        off_session?: true;
        confirm?: true;
        /** Card-network "credential on file" declaration for a charge on a saved card. */
        payment_method_options?: { card: { stored_credential_usage: "unscheduled" | "recurring" } };
      },
      opts?: RequestOpts,
    ): Promise<ApiPaymentIntent>;
    retrieve(id: string, params?: { expand: string[] }, opts?: RequestOpts): Promise<ApiPaymentIntent>;
    cancel(id: string, params?: Record<string, never>, opts?: RequestOpts): Promise<ApiPaymentIntent>;
    /** Newest first, at most 100; there is no metadata filter, so callers match metadata themselves. */
    list(params: { customer: string; limit: number }, opts?: RequestOpts): Promise<{ data: ApiPaymentIntent[] }>;
  };
  setupIntents: {
    create(
      params: {
        customer: string;
        usage: "off_session";
        metadata: Metadata;
        allowed_payment_method_types: ["card"];
      },
      opts?: RequestOpts,
    ): Promise<ApiSetupIntent>;
    retrieve(id: string, params?: { expand: string[] }, opts?: RequestOpts): Promise<ApiSetupIntent>;
    cancel(id: string, params?: Record<string, never>, opts?: RequestOpts): Promise<ApiSetupIntent>;
  };
  paymentMethods: {
    list(params: { customer: string; type: "card"; limit: number }, opts?: RequestOpts): Promise<{ data: ApiPaymentMethod[] }>;
  };
  refunds: {
    create(params: { payment_intent: string; amount: number; metadata?: Metadata }, opts?: RequestOpts): Promise<ApiRefund>;
    list(params: { payment_intent: string; limit: number }, opts?: RequestOpts): Promise<{ data: ApiRefund[] }>;
  };
  webhooks: {
    constructEvent(payload: string, header: string, secret: string): ApiEvent;
  };
}

/**
 * The Stripe client. Server only: the secret key is read by the route and passed in, and this
 * module is imported by nothing a browser bundle can reach.
 */
export function createStripe(secretKey: string): StripeApi {
  const client = new Stripe(secretKey, {
    apiVersion: STRIPE_API_VERSION,
    // One automatic retry (the SDK re-sends the same idempotency key), short timeouts: a route
    // must answer well inside the platform limit.
    maxNetworkRetries: 1,
    timeout: 10_000,
    telemetry: false,
    appInfo: { name: "clearsweep" },
  });
  return client satisfies StripeApi;
}

/** One shape for PaymentIntents and SetupIntents, with ids instead of expandable objects. */
export interface Intent {
  id: string;
  kind: "payment" | "setup";
  status: string;
  /** Cents asked for; 0 for a SetupIntent. */
  amount: number;
  /** Cents Stripe actually collected; 0 for a SetupIntent. */
  amountReceived: number;
  /** Cents already refunded on the intent's charge. */
  amountRefunded: number;
  clientSecret: string | null;
  customer: string | null;
  metadata: Metadata;
  paymentMethod: string | null;
  card: { brand: string; last4: string } | null;
  /** Stripe's customer-facing reason for the last failed attempt. */
  lastError: string | null;
}

export const isSetupIntentId = (id: string) => id.startsWith("seti_");
/** Stripe object ids are short ASCII tokens; anything else never reaches the API. */
export const isStripeId = (id: unknown, prefix: string): id is string =>
  typeof id === "string" && id.length <= 255 && id.startsWith(prefix) && /^[A-Za-z0-9_]+$/.test(id);

const idOf = (v: string | { id: string } | null | undefined) => (typeof v === "string" ? v : (v?.id ?? null));
const cardOf = (pm: string | ApiPaymentMethod | null | undefined) => {
  const card = typeof pm === "object" && pm ? pm.card : null;
  // Brand and last four digits are the only card details that ever leave this function.
  return card?.brand && card.last4 && /^\d{4}$/.test(card.last4) ? { brand: String(card.brand).slice(0, 40), last4: card.last4 } : null;
};
const cents = (v: number | null | undefined) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : 0);

export function fromPaymentIntent(pi: ApiPaymentIntent): Intent {
  const charge = typeof pi.latest_charge === "object" && pi.latest_charge ? pi.latest_charge : null;
  return {
    id: pi.id,
    kind: "payment",
    status: pi.status,
    amount: cents(pi.amount),
    amountReceived: cents(pi.amount_received),
    amountRefunded: charge?.refunded ? Math.max(cents(charge.amount_refunded), 1) : cents(charge?.amount_refunded),
    clientSecret: pi.client_secret ?? null,
    customer: idOf(pi.customer),
    metadata: pi.metadata ?? {},
    paymentMethod: idOf(pi.payment_method),
    card: cardOf(pi.payment_method),
    lastError: pi.last_payment_error?.message ?? null,
  };
}

export function fromSetupIntent(si: ApiSetupIntent): Intent {
  return {
    id: si.id,
    kind: "setup",
    status: si.status,
    amount: 0,
    amountReceived: 0,
    amountRefunded: 0,
    clientSecret: si.client_secret ?? null,
    customer: idOf(si.customer),
    metadata: si.metadata ?? {},
    paymentMethod: idOf(si.payment_method),
    card: cardOf(si.payment_method),
    lastError: null,
  };
}

/** The intent as Stripe has it right now, with the card (brand, last 4) and refund state. */
export async function retrieveIntent(stripe: StripeApi, id: string): Promise<Intent> {
  return isSetupIntentId(id)
    ? fromSetupIntent(await stripe.setupIntents.retrieve(id, { expand: ["payment_method"] }))
    : fromPaymentIntent(await stripe.paymentIntents.retrieve(id, { expand: ["payment_method", "latest_charge"] }));
}

/**
 * Cards only, said on every intent rather than left to a dashboard setting. On this API version
 * `payment_method_types` is no longer writable (400 `payment_method_types_no_longer_supported`),
 * and `allowed_payment_method_types` is MUTUALLY EXCLUSIVE with `automatic_payment_methods`,
 * `excluded_payment_method_types` and `payment_method_configuration` — so it is sent alone, and
 * `StripeApi` has no field for the others. The browser's Elements must say the same
 * (`allowedPaymentMethodTypes: ["card"]`). No `return_url` is ever sent: the browser confirms
 * checkout intents itself, and the only server-side confirmation is the off-session charge, where
 * nobody is present to be redirected (and a URL taken from configuration would make a re-sent
 * request differ from the original, which Stripe refuses under the same idempotency key).
 */
export const CARD_ONLY: ["card"] = ["card"];

/**
 * Cancels an intent nobody should pay any more. False when Stripe did not cancel it — it may
 * already be paid, so the caller must look at it before moving on.
 */
export async function cancelIntent(stripe: StripeApi, id: string): Promise<boolean> {
  try {
    if (isSetupIntentId(id)) await stripe.setupIntents.cancel(id);
    else await stripe.paymentIntents.cancel(id);
    return true;
  } catch {
    return false;
  }
}

/** The card charged later: the customer's default, else their most recently saved card. */
export async function savedPaymentMethod(stripe: StripeApi, customer: string, opts?: RequestOpts): Promise<string | null> {
  const found = await stripe.customers.retrieve(customer, {}, opts);
  if (found.deleted) return null;
  const preferred = idOf(found.invoice_settings?.default_payment_method);
  if (preferred) return preferred;
  const cards = await stripe.paymentMethods.list({ customer, type: "card", limit: 1 }, opts);
  return cards.data[0]?.id ?? null;
}

export type StripeFailure =
  /** The card was refused: `message` is Stripe's wording for the customer. */
  | { kind: "card"; code: string; message: string; intentId: string | null }
  /** Stripe rejected the request itself (missing object, bad amount…). */
  | { kind: "invalid"; code: string }
  /** Nobody knows whether it happened: timeouts, 5xx, rate limits, key problems, idempotency conflicts. */
  | { kind: "unknown"; code: string };

/**
 * Stripe's refusal to replay a request because its parameters differ from the first one sent with
 * the same idempotency key. The first request DID run — its result exists and can be looked up.
 */
export function isIdempotencyMismatch(e: unknown): boolean {
  const err = (typeof e === "object" && e !== null ? e : {}) as { type?: unknown; code?: unknown; statusCode?: unknown };
  // `idempotency_key_in_use` (409) is a different thing: the first request is still running.
  return (err.type === "StripeIdempotencyError" || err.type === "idempotency_error") && err.code !== "idempotency_key_in_use";
}

const CARD_MESSAGE = "Your card was declined.";
export const AUTH_REQUIRED_MESSAGE = "Your bank needs you to approve this payment. Update your card to continue.";

/** Sorts a thrown Stripe error into what the caller may do next. Never exposes the raw error. */
export function classifyStripeError(e: unknown): StripeFailure {
  const err = (typeof e === "object" && e !== null ? e : {}) as {
    type?: unknown;
    code?: unknown;
    message?: unknown;
    statusCode?: unknown;
    payment_intent?: { id?: unknown } | null;
  };
  const type = typeof err.type === "string" ? err.type : "";
  const code = typeof err.code === "string" && /^[a-z0-9_]{1,80}$/.test(err.code) ? err.code : "";
  if (type === "StripeCardError" || type === "card_error") {
    const intentId = isStripeId(err.payment_intent?.id, "pi_") ? err.payment_intent.id : null;
    if (code === "authentication_required") return { kind: "card", code, message: AUTH_REQUIRED_MESSAGE, intentId };
    const message = typeof err.message === "string" && err.message.trim() ? err.message.trim().slice(0, 300) : CARD_MESSAGE;
    return { kind: "card", code: code || "card_declined", message, intentId };
  }
  if (type === "StripeInvalidRequestError" || type === "invalid_request_error") {
    // A 5xx or 429 wearing an invalid-request type is still an unknown outcome.
    const status = typeof err.statusCode === "number" ? err.statusCode : 400;
    if (status < 500 && status !== 429 && status !== 409) return { kind: "invalid", code: code || "invalid_request" };
  }
  return { kind: "unknown", code: code || type || "error" };
}
