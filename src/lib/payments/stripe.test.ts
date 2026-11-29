import { describe, expect, it } from "vitest";
import { paymentsDb } from "./db";
import { DbError, PayError, toPayError } from "./errors";
import { AUTH_REQUIRED_MESSAGE, classifyStripeError, fromPaymentIntent, isStripeId } from "./stripe";

describe("classifyStripeError", () => {
  it("keeps Stripe's customer wording for card errors only", () => {
    expect(classifyStripeError({ type: "StripeCardError", code: "card_declined", message: "Your card was declined.", payment_intent: { id: "pi_1" } })).toEqual({
      kind: "card",
      code: "card_declined",
      message: "Your card was declined.",
      intentId: "pi_1",
    });
    expect(classifyStripeError({ type: "StripeCardError", code: "authentication_required", message: "x" })).toMatchObject({ kind: "card", message: AUTH_REQUIRED_MESSAGE, intentId: null });
  });

  it("separates requests Stripe refused from outcomes nobody knows", () => {
    expect(classifyStripeError({ type: "StripeInvalidRequestError", code: "resource_missing", statusCode: 404 })).toEqual({ kind: "invalid", code: "resource_missing" });
    for (const e of [
      { type: "StripeConnectionError" },
      { type: "StripeAPIError", statusCode: 500 },
      { type: "StripeRateLimitError", statusCode: 429 },
      { type: "StripeIdempotencyError" },
      { type: "StripeInvalidRequestError", statusCode: 409, code: "idempotency_key_in_use" },
      { type: "StripeAuthenticationError" },
      new Error("anything"),
      null,
      "x",
    ])
      expect(classifyStripeError(e).kind).toBe("unknown");
  });
});

describe("fromPaymentIntent", () => {
  it("reduces a card to brand and last 4 and reports refunds", () => {
    const intent = fromPaymentIntent({
      id: "pi_1",
      status: "succeeded",
      amount: 4500,
      amount_received: 4500,
      customer: { id: "cus_1" },
      payment_method: { id: "pm_1", card: { brand: "visa", last4: "4242", exp_month: 1, fingerprint: "f" } as never },
      latest_charge: { amount_refunded: 0, refunded: false },
    });
    expect(intent).toMatchObject({ customer: "cus_1", paymentMethod: "pm_1", card: { brand: "visa", last4: "4242" }, amountRefunded: 0 });
    expect(Object.keys(intent.card!)).toEqual(["brand", "last4"]);
    expect(fromPaymentIntent({ id: "pi_2", status: "succeeded", amount: 100, latest_charge: { refunded: true } }).amountRefunded).toBeGreaterThan(0);
    expect(fromPaymentIntent({ id: "pi_3", status: "succeeded", amount: 100, payment_method: { id: "pm", card: { brand: "visa", last4: "42424242" } } }).card).toBeNull();
  });
});

it("isStripeId accepts only plain prefixed ids", () => {
  expect(isStripeId("seti_1AbC", "seti_")).toBe(true);
  for (const bad of ["pi_1", "seti_1/../x", "seti_1?expand", "", null, 4, "seti_" + "a".repeat(300)]) expect(isStripeId(bad, "seti_")).toBe(false);
});

describe("toPayError", () => {
  it("maps database refusals written for users and hides everything else", () => {
    expect(toPayError(new DbError("f", "CS001", "Your quote changed."), "t").body()).toEqual({ error: "Your quote changed.", code: "CS001" });
    expect(toPayError(new DbError("f", "CS004", "Already booked", "job-1"), "t").body()).toEqual({ error: "Already booked", code: "CS004", details: "job-1" });
    expect(toPayError(new DbError("f", "P0001", "Checkout not found"), "t")).toMatchObject({ status: 404, code: "not_found" });
    expect(toPayError(new DbError("f", "P0001", "Pick a later time"), "t").body()).toEqual({ error: "Pick a later time", code: "rejected" });
    const hidden = toPayError(new DbError("f", "42883", null), "t");
    expect([hidden.status, hidden.code]).toEqual([502, "unavailable"]);
    expect(toPayError(new TypeError("x is undefined"), "t")).toMatchObject({ status: 500, code: "server_error" });
    const own = new PayError(409, "payment_incomplete", "no");
    expect(toPayError(own, "t")).toBe(own);
  });
});

describe("paymentsDb", () => {
  const db = (data: unknown, error: { code?: string; message?: string } | null = null) => paymentsDb({ rpc: async () => ({ data, error }) });

  it("keeps database wording only for user-facing codes", async () => {
    await expect(db(null, { code: "P0001", message: "Nothing to retry" }).queueBalanceRetry("u", "j")).rejects.toMatchObject({ userMessage: "Nothing to retry" });
    await expect(db(null, { code: "23505", message: 'duplicate key (email)=("a@b.c")' }).queueBalanceRetry("u", "j")).rejects.toMatchObject({ userMessage: null, code: "23505" });
    await expect(paymentsDb({ rpc: async () => Promise.reject(new Error("fetch failed")) }).customer("u")).rejects.toMatchObject({ code: "network" });
  });

  it("refuses amounts that are not whole, non-negative cents", async () => {
    const base = { status: "open", quote: {}, deposit: 45 };
    for (const deposit_cents of [45.5, -1, "4500", null, undefined, Number.NaN]) await expect(db({ ...base, deposit_cents }).prepareCheckout("u", "r", {})).rejects.toBeInstanceOf(DbError);
    await expect(db({ ...base, deposit_cents: 4500 }).prepareCheckout("u", "r", {})).resolves.toMatchObject({ depositCents: 4500, intentType: "payment" });
    // $0 is always a SetupIntent, whatever the row claims.
    await expect(db({ ...base, deposit: 0, deposit_cents: 0, intent_type: "payment" }).prepareCheckout("u", "r", {})).resolves.toMatchObject({ intentType: "setup" });
  });

  it("rejects answers of the wrong shape instead of guessing", async () => {
    await expect(db({ status: "weird" }).finalizeCheckout("r", "pi", 1, null, null)).rejects.toBeInstanceOf(DbError);
    await expect(db({ status: "booked", job_id: null }).finalizeCheckout("r", "pi", 1, null, null)).rejects.toBeInstanceOf(DbError);
    await expect(db("yes").recordStripeEvent("evt", "t")).rejects.toBeInstanceOf(DbError);
    await expect(db(null).checkout("u", "r")).resolves.toBeNull();
    await expect(db([{ pay_claim_payment_tasks: { task_id: "t", kind: "refund", amount_cents: 5, idempotency_key: "k" } }]).claimTasks(1)).resolves.toMatchObject([{ taskId: "t", amountCents: 5 }]);
  });
});

describe("the fake Stripe refuses what the real API refuses", () => {
  it("rejects payment_method_types and allowed_payment_method_types combined with its exclusive parameters", async () => {
    const { FakeStripe } = await import("./testing/harness");
    const base = { amount: 100, currency: "usd", customer: "cus_1", metadata: {}, allowed_payment_method_types: ["card"] };
    for (const extra of [{ automatic_payment_methods: { enabled: true } }, { excluded_payment_method_types: ["link"] }, { payment_method_configuration: "pmc_1" }]) {
      const fake = new FakeStripe();
      await expect(fake.paymentIntents.create({ ...base, ...extra } as never)).rejects.toMatchObject({ code: "parameters_exclusive" });
      await expect(fake.setupIntents.create({ customer: "cus_1", usage: "off_session", metadata: {}, allowed_payment_method_types: ["card"], ...extra } as never)).rejects.toMatchObject({ code: "parameters_exclusive" });
      expect(fake.intents.size + fake.setups.size).toBe(0);
    }
    const fake = new FakeStripe();
    await expect(fake.paymentIntents.create({ ...base, allowed_payment_method_types: undefined, payment_method_types: ["card"] } as never)).rejects.toMatchObject({ code: "payment_method_types_no_longer_supported" });
    await expect(fake.paymentIntents.create(base as never)).resolves.toMatchObject({ status: "requires_payment_method" });
  });
});
