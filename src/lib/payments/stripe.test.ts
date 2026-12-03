import { describe, expect, it } from "vitest";
import { paymentsDb } from "./db";
import { DbError, PayError, toPayError } from "./errors";
import { AUTH_REQUIRED_MESSAGE, classifyStripeError, detachCards, fromPaymentIntent, fromSetupIntent, isLinkCard, isStripeId, savedCard } from "./stripe";
import { FakeStripe, stripeError } from "./testing/harness";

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

describe("the fake Stripe treats saved cards as the real API does", () => {
  const intentFor = (fake: FakeStripe, customer: string) => fake.paymentIntents.create({ amount: 100, currency: "usd", customer, metadata: {}, allowed_payment_method_types: ["card"] });
  const sdk = { use_stripe_sdk: true } as const;

  it("confirms only an intent still waiting for payment, only with a card attached to the intent's own customer", async () => {
    const fake = new FakeStripe();
    const mine = fake.customerWithCard("cus_a").paymentMethod;
    const theirs = fake.customerWithCard("cus_b").paymentMethod;
    const pi = await intentFor(fake, "cus_a");
    await expect(fake.paymentIntents.confirm(pi.id, { payment_method: theirs, ...sdk })).rejects.toMatchObject({ code: "payment_method_unexpected_state" });
    await expect(fake.paymentIntents.confirm(pi.id, { payment_method: "pm_nope", ...sdk })).rejects.toMatchObject({ code: "resource_missing" });
    await expect(fake.paymentIntents.confirm("pi_nope", { payment_method: mine, ...sdk })).rejects.toMatchObject({ code: "resource_missing" });
    expect(fake.intents.get(pi.id)!.status).toBe("requires_payment_method");
    await expect(fake.paymentIntents.confirm(pi.id, { payment_method: mine, ...sdk })).resolves.toMatchObject({ status: "succeeded", amount_received: 100 });
    // Paid: a second confirmation (double tap) is refused, never a second charge.
    await expect(fake.paymentIntents.confirm(pi.id, { payment_method: mine, ...sdk })).rejects.toMatchObject({ code: "payment_intent_unexpected_state" });
    const cancelled = await intentFor(fake, "cus_a");
    await fake.paymentIntents.cancel(cancelled.id);
    await expect(fake.paymentIntents.confirm(cancelled.id, { payment_method: mine, ...sdk })).rejects.toMatchObject({ code: "payment_intent_unexpected_state" });
  });

  it("needs somewhere to send a bank check, and takes no create-only parameters on confirm", async () => {
    const fake = new FakeStripe();
    const pm = fake.customerWithCard("cus_a").paymentMethod;
    const pi = await intentFor(fake, "cus_a");
    fake.onSession = () => "requires_action";
    await expect(fake.paymentIntents.confirm(pi.id, { payment_method: pm } as never)).rejects.toMatchObject({ code: "parameter_missing" });
    await expect(fake.paymentIntents.confirm(pi.id, { payment_method: pm, ...sdk, off_session: true } as never)).rejects.toMatchObject({ code: "parameter_unknown" });
    await expect(fake.paymentIntents.confirm(pi.id, { payment_method: pm, ...sdk })).resolves.toMatchObject({ status: "requires_action", next_action: { type: "use_stripe_sdk" } });
    expect(fromPaymentIntent(fake.intents.get(pi.id)!)).toMatchObject({ status: "requires_action", nextAction: "use_stripe_sdk" });
  });

  it("a detached card is gone for good: not listed, not confirmable, not a default, not detachable twice", async () => {
    const fake = new FakeStripe();
    const pm = fake.customerWithCard("cus_a").paymentMethod;
    await fake.paymentMethods.detach(pm);
    expect((await fake.paymentMethods.list({ customer: "cus_a", limit: 10 })).data).toEqual([]);
    expect(fake.people.get("cus_a")!.invoice_settings).toEqual({ default_payment_method: null });
    const pi = await intentFor(fake, "cus_a");
    await expect(fake.paymentIntents.confirm(pi.id, { payment_method: pm, ...sdk })).rejects.toMatchObject({ code: "payment_method_unexpected_state" });
    await expect(fake.customers.update("cus_a", { invoice_settings: { default_payment_method: pm } })).rejects.toMatchObject({ type: "StripeInvalidRequestError" });
    await expect(fake.paymentMethods.detach(pm)).rejects.toMatchObject({ code: "payment_method_unexpected_state" });
    await expect(fake.paymentMethods.detach("pm_nope")).rejects.toMatchObject({ code: "resource_missing" });
  });

  it("lists a customer's own cards, newest first, up to the limit", async () => {
    const fake = new FakeStripe();
    const a = fake.customerWithCard("cus_a").paymentMethod;
    const b = fake.attach("cus_a");
    fake.customerWithCard("cus_b");
    expect((await fake.paymentMethods.list({ customer: "cus_a", limit: 10 })).data.map((m) => m.id)).toEqual([b, a]);
    expect((await fake.paymentMethods.list({ customer: "cus_a", limit: 1 })).data.map((m) => m.id)).toEqual([b]);
  });
});

describe("savedCard / detachCards", () => {
  it("returns the default card, else the newest, and only brand and last four beside the id", async () => {
    const fake = new FakeStripe();
    const first = fake.customerWithCard("cus_a").paymentMethod;
    const newer = fake.attach("cus_a", { brand: "mastercard", last4: "4444" });
    expect(await savedCard(fake, "cus_a")).toEqual({ id: first, brand: "visa", last4: "4242" });
    await fake.paymentMethods.detach(first);
    expect(await savedCard(fake, "cus_a")).toEqual({ id: newer, brand: "mastercard", last4: "4444" });
    await fake.paymentMethods.detach(newer);
    expect(await savedCard(fake, "cus_a")).toBeNull();
  });

  it("is null for a missing or deleted customer and for Link, but an outage is not 'no card'", async () => {
    const fake = new FakeStripe();
    expect(await savedCard(fake, "cus_nope")).toBeNull();
    fake.customerWithCard("cus_link", { brand: "link", last4: "0000", wallet: { type: "link" } });
    expect(await savedCard(fake, "cus_link")).toBeNull();
    fake.customerWithCard("cus_gone");
    fake.people.get("cus_gone")!.deleted = true;
    expect(await savedCard(fake, "cus_gone")).toBeNull();
    fake.customerWithCard("cus_a");
    fake.failures["paymentMethods.list"] = [stripeError("StripeAPIError", "api_error", "down", { statusCode: 500 })];
    await expect(savedCard(fake, "cus_a")).rejects.toMatchObject({ code: "api_error" });
  });

  it("recognises Link behind a card-typed payment method", () => {
    expect(isLinkCard({ brand: "link", last4: "0000" })).toBe(true);
    expect(isLinkCard({ brand: "visa", last4: "4242", wallet: { type: "link" } })).toBe(true);
    expect(isLinkCard({ brand: "visa", last4: "4242", wallet: { type: "apple_pay" } })).toBe(false);
    expect(isLinkCard({ brand: "visa", last4: "4242" })).toBe(false);
    expect(fromSetupIntent({ id: "seti_1", status: "succeeded", payment_method: { id: "pm_1", card: { brand: "link", last4: "0000", wallet: { type: "link" } } } }).viaLink).toBe(true);
    expect(fromSetupIntent({ id: "seti_1", status: "succeeded", payment_method: "pm_1" }).viaLink).toBe(false);
  });

  it("detaches all but the card to keep, tolerates a card that is already gone, and reports an outage", async () => {
    const fake = new FakeStripe();
    const keep = fake.customerWithCard("cus_a").paymentMethod;
    fake.attach("cus_a");
    fake.attach("cus_a");
    const other = fake.customerWithCard("cus_b").paymentMethod;
    fake.failures["paymentMethods.detach"] = [stripeError("StripeInvalidRequestError", "payment_method_unexpected_state", "not attached", { statusCode: 400 })];
    expect(await detachCards(fake, "cus_a", keep)).toBe(1); // one refused as already detached
    expect(await detachCards(fake, "cus_a", keep)).toBe(1);
    expect(fake.attached("cus_a")).toEqual([keep]);
    expect(fake.attached("cus_b")).toEqual([other]);
    expect(await detachCards(fake, "cus_nope", null)).toBe(0);
    fake.failures["paymentMethods.detach"] = [stripeError("StripeConnectionError", "", "timeout")];
    await expect(detachCards(fake, "cus_a", null)).rejects.toBeTruthy();
    expect(await detachCards(fake, "cus_a", null)).toBe(1);
    expect(fake.attached("cus_a")).toEqual([]);
  });
});

describe("paymentsDb.clearCard", () => {
  const db = (data: unknown, error: { code?: string; message?: string } | null = null) => paymentsDb({ rpc: async () => ({ data, error }) });

  it("reads the customer id from the documented object (or a bare id)", async () => {
    await expect(db({ stripe_customer_id: "cus_1", cleared: true, card_brand: "visa", card_last4: "4242" }).clearCard("u")).resolves.toEqual({ stripeCustomerId: "cus_1" });
    await expect(db({ stripe_customer_id: null, cleared: false }).clearCard("u")).resolves.toEqual({ stripeCustomerId: null });
    await expect(db("cus_2").clearCard("u")).resolves.toEqual({ stripeCustomerId: "cus_2" });
  });

  it("never takes an unexpected answer for a cleared card", async () => {
    for (const data of [null, undefined, true, [], {}, { cleared: true }, { stripe_customer_id: 7 }, { stripe_customer_id: "" }])
      await expect(db(data).clearCard("u")).rejects.toBeInstanceOf(DbError);
  });

  it("passes the refusal on as a 409 with the database's sentence, and a missing function as a 5xx", async () => {
    const refusal = await db(null, { code: "CS010", message: "Pause your plan before removing your card." }).clearCard("u").catch((e: unknown) => e);
    expect(toPayError(refusal, "card")).toMatchObject({ status: 409, code: "rejected", message: "Pause your plan before removing your card." });
    const missing = await db(null, { code: "PGRST202", message: "Could not find the function public.pay_clear_card(p_user) in the schema cache" }).clearCard("u").catch((e: unknown) => e);
    expect(toPayError(missing, "card")).toMatchObject({ status: 502, code: "unavailable" });
    expect(toPayError(missing, "card").message).not.toContain("pay_clear_card");
  });

  it("reads the card label of the profile", async () => {
    await expect(db({ payments_mode: "stripe", live: true, stripe_customer_id: "cus_1", card_brand: "visa", card_last4: "4242" }).customer("u")).resolves.toMatchObject({ cardBrand: "visa", cardLast4: "4242" });
    await expect(db({ payments_mode: "stripe", live: true, card_last4: "42424" }).customer("u")).resolves.toMatchObject({ cardBrand: null, cardLast4: null });
  });
});
