import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signLocation } from "@/lib/geocode/token";
import { ALEX, BLAKE, PLACE, REQUEST, SECRETS, cardError, fresh, leaks, locationToken, post, resetWorld, startBody, stripeError, world } from "@/lib/payments/testing/harness";

vi.mock("stripe", async () => (await import("@/lib/payments/testing/harness")).stripeModule());
vi.mock("@supabase/supabase-js", async () => (await import("@/lib/payments/testing/harness")).supabaseModule());

let POST: (r: Request) => Promise<Response>;
beforeEach(async () => {
  resetWorld();
  POST = (await fresh(() => import("./route"))).POST;
});
afterEach(() => {
  expect(leaks()).toEqual([]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("POST /api/checkout/start", () => {
  it.each(["STRIPE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY", "GEOCODE_SIGNING_SECRET", "NEXT_PUBLIC_SUPABASE_URL"])("answers 503 without %s and touches nothing", async (name) => {
    vi.stubEnv(name, "");
    const res = await post(POST, startBody());
    expect(res.status).toBe(503);
    expect(res.json.code).toBe("not_configured");
    expect(world.db.calls).toEqual([]);
    expect(world.stripe.calls).toEqual([]);
  });

  it("refuses requests without a valid session", async () => {
    expect((await post(POST, startBody(), { user: null })).status).toBe(401);
    expect((await post(POST, startBody(), { user: null, headers: { Authorization: "Bearer forged" } })).status).toBe(401);
    expect(world.db.calls).toEqual([]);
  });

  it("accepts only a JSON object of at most 200 KB", async () => {
    expect((await post(POST, null, { headers: { "Content-Type": "text/plain" }, raw: JSON.stringify(startBody()) })).status).toBe(415);
    expect((await post(POST, null, { raw: "{not json" })).status).toBe(400);
    expect((await post(POST, null, { raw: "[1]" })).status).toBe(400);
    const big = await post(POST, startBody({}, { layout_notes: "x".repeat(201 * 1024) }));
    expect(big.status).toBe(413);
    expect(world.db.calls).toEqual([]);
  });

  it("validates the request before the database or Stripe hear of it", async () => {
    const bad: [Record<string, unknown>, Record<string, unknown>, string][] = [
      [{ request_id: "not-a-uuid" }, {}, "invalid_request"],
      [{ request_id: `${REQUEST}'; drop table jobs;--` }, {}, "invalid_request"],
      [{ consent: false }, {}, "consent_required"],
      [{ consent: "true" }, {}, "consent_required"],
      [{ location_token: undefined }, {}, "location_invalid"],
      [{ booking: "x" }, {}, "invalid_request"],
      [{}, { expected_deposit: "45" }, "invalid_request"],
      [{}, { expected_total: -1 }, "invalid_request"],
      [{}, { tier: "Deep; select" }, "invalid_request"],
      [{}, { flooring: "hardwood" }, "invalid_request"],
      [{}, { scheduled_window: "soon" }, "invalid_request"],
      [{}, { rooms: {} }, "invalid_request"],
    ];
    for (const [over, booking, code] of bad) {
      const res = await post(POST, startBody(over, booking));
      expect([res.status, res.json.code]).toEqual([400, code]);
    }
    expect(world.db.calls).toEqual([]);
    expect(world.stripe.calls).toEqual([]);
  });

  it("rejects a missing, forged, altered, wrongly signed or expired location token", async () => {
    const good = locationToken();
    const [payload, mac] = good.split(".");
    const moved = Buffer.from(JSON.stringify({ label: "1 Faraway Rd", lat: 10, lng: 10, exp: Math.floor(Date.now() / 1000) + 600 })).toString("base64url");
    const tokens = [
      "",
      "abc",
      `${payload}.`,
      `${moved}.${mac}`,
      `${payload}.${mac.slice(0, -2)}AA`,
      signLocation(PLACE, "another-secret"),
      locationToken(Date.now() - 31 * 60 * 1000),
    ];
    for (const location_token of tokens) {
      const res = await post(POST, startBody({ location_token }));
      expect([res.status, res.json.code]).toEqual([400, "location_invalid"]);
    }
    expect(world.db.calls).toEqual([]);
    expect(world.stripe.calls).toEqual([]);
  });

  it("creates a PaymentIntent for the database's deposit, whatever the body claims", async () => {
    const res = await post(
      POST,
      startBody(
        { amount: 1, deposit_cents: 1, user: BLAKE, customer: "cus_other" },
        { amount: 1, deposit: 0.01, address: "1 Faraway Rd", lat: 10, lng: 10, p_lat: 10, p_address: "1 Faraway Rd", card_last4: "0000" },
      ),
    );
    expect(res.status).toBe(200);
    expect(res.json).toEqual({
      client_secret: expect.stringMatching(/^pi_\d+_secret_/),
      intent_type: "payment",
      deposit: 45,
      deposit_cents: 4500,
      quote: expect.objectContaining({ total: 180, deposit: 45 }),
    });
    expect(res.headers.get("cache-control")).toContain("no-store");

    // The database was asked as this user, with the signed location and none of the smuggled fields.
    const prepared = world.db.last("pay_prepare_checkout")!;
    expect(prepared.p_user).toBe(ALEX);
    expect(prepared.p_request_id).toBe(REQUEST);
    const payload = prepared.p_payload as Record<string, unknown>;
    expect(payload).toMatchObject({ p_address: PLACE.label, p_lat: PLACE.lat, p_lng: PLACE.lng, consent: true, p_expected_deposit: 45, p_tier: "standard" });
    expect(Object.keys(payload).sort()).toEqual(
      ["consent", "p_address", "p_bathrooms", "p_bedrooms", "p_booking_type", "p_condition", "p_expected_cancel_hours", "p_expected_deposit", "p_expected_total", "p_flooring", "p_lat", "p_layout_notes", "p_lng", "p_plan", "p_rooms", "p_scheduled_end", "p_scheduled_window", "p_sqft", "p_tier"],
    );

    // Stripe: one customer, one intent, exact parameters and idempotency keys.
    expect(world.stripe.key).toBe(SECRETS.stripe);
    expect(world.stripeConfig.apiVersion).toBe("2026-11-18.endive");
    expect(world.stripe.last("customers.create")).toMatchObject({ params: { metadata: { user: ALEX } }, opts: { idempotencyKey: `customer:${ALEX}` } });
    const created = world.stripe.last("paymentIntents.create")!;
    expect(created.params).toEqual({
      amount: 4500,
      currency: "usd",
      customer: "cus_1",
      setup_future_usage: "off_session",
      allowed_payment_method_types: ["card"],
      metadata: { checkout_session: REQUEST, user: ALEX },
    });
    expect(created.opts).toEqual({ idempotencyKey: `checkout:${REQUEST}:4500` });
    expect(world.db.last("pay_attach_checkout_intent")).toEqual({ p_request_id: REQUEST, p_user: ALEX, p_intent_id: "pi_2", p_stripe_customer_id: "cus_1" });
  });

  it("returns the same intent when start is replayed", async () => {
    const first = await post(POST, startBody());
    const again = await post(POST, startBody());
    const [a, b] = await Promise.all([post(POST, startBody()), post(POST, startBody())]);
    for (const r of [again, a, b]) expect(r.json.client_secret).toBe(first.json.client_secret);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
    expect(world.stripe.count("customers.create")).toBe(1);
    expect(world.stripe.intents.size).toBe(1);
  });

  it("recovers the same intent when the database never heard about the first one", async () => {
    world.db.broken.add("pay_attach_checkout_intent");
    expect((await post(POST, startBody())).status).toBe(502);
    world.db.broken.clear();
    const res = await post(POST, startBody());
    expect(res.status).toBe(200);
    expect(world.stripe.intents.size).toBe(1); // Stripe replayed the first creation for the same key
    expect(world.db.sessions.get(REQUEST)!.intentId).toBe([...world.stripe.intents.keys()][0]);
  });

  it("hides another user's request id", async () => {
    await post(POST, startBody());
    const res = await post(POST, startBody(), { user: BLAKE });
    expect([res.status, res.json.code]).toEqual([404, "not_found"]);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
    expect(world.db.sessions.get(REQUEST)!.user).toBe(ALEX);
  });

  it("uses a SetupIntent when nothing is due now", async () => {
    world.db.depositCents = 0;
    const res = await post(POST, startBody({}, { expected_deposit: 0 }));
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({ intent_type: "setup", deposit: 0, deposit_cents: 0, client_secret: expect.stringMatching(/^seti_/) });
    expect(world.stripe.count("paymentIntents.create")).toBe(0);
    const made = world.stripe.last("setupIntents.create")!;
    expect(made.params).toEqual({ customer: "cus_1", usage: "off_session", allowed_payment_method_types: ["card"], metadata: { checkout_session: REQUEST, user: ALEX } });
    expect(made.opts).toEqual({ idempotencyKey: `checkout:${REQUEST}:0` });
  });

  it("replaces the intent when the deposit changed, and cancels the old one", async () => {
    const first = await post(POST, startBody());
    world.db.depositCents = 6000;
    const second = await post(POST, startBody({}, { expected_deposit: 60 }));
    expect(second.json.deposit_cents).toBe(6000);
    expect(second.json.client_secret).not.toBe(first.json.client_secret);
    const [old, current] = [...world.stripe.intents.values()];
    expect(old.status).toBe("canceled");
    expect(current.amount).toBe(6000);
    expect(world.stripe.last("paymentIntents.create")!.opts).toEqual({ idempotencyKey: `checkout:${REQUEST}:6000:after:${old.id}` });
    // Back to the first amount: a third, live intent — never the cancelled one replayed.
    world.db.depositCents = 4500;
    const third = await post(POST, startBody());
    expect(world.stripe.intents.size).toBe(3);
    expect(third.json.client_secret).not.toBe(first.json.client_secret);
  });

  it("settles a replaced intent that was paid in another tab: refund queued and sent, no second intent", async () => {
    await post(POST, startBody());
    const first = world.db.sessions.get(REQUEST)!.intentId!;
    world.stripe.confirm(first); // paid in tab 1
    world.db.depositCents = 5000; // tab 2: another booking, another deposit
    const second = await post(POST, startBody({}, { expected_deposit: 50 }));
    expect(second.status).toBe(409);
    expect(second.json).toMatchObject({ code: "CS001", refunded: true });
    expect(world.db.tasks).toHaveLength(1);
    expect(world.db.tasks[0]).toMatchObject({ kind: "refund", amount_cents: 4500, payment_intent_id: first, status: "done" });
    expect(world.stripe.made).toHaveLength(1);
    expect(world.stripe.intents.size).toBe(1); // nothing new to pay
    expect(world.db.jobs).toHaveLength(0);
  });

  it("queues the refund of a paid replaced intent even when it cannot be sent right now", async () => {
    await post(POST, startBody());
    world.stripe.confirm(world.db.sessions.get(REQUEST)!.intentId!);
    world.db.depositCents = 5000;
    world.stripe.failures["refunds.create"] = [stripeError("StripeConnectionError", "", "down")];
    const second = await post(POST, startBody({}, { expected_deposit: 50 }));
    expect(second.json).toMatchObject({ code: "CS001", refunded: false });
    expect(world.db.tasks).toHaveLength(1);
    expect(world.stripe.intents.size).toBe(1);
  });

  it("waits (202) rather than offer a second payment while a replaced intent is still settling", async () => {
    await post(POST, startBody());
    world.stripe.confirm(world.db.sessions.get(REQUEST)!.intentId!, "processing");
    world.db.depositCents = 5000;
    const second = await post(POST, startBody({}, { expected_deposit: 50 }));
    expect(second.status).toBe(202);
    expect(world.stripe.intents.size).toBe(1);
  });

  it("checks an old intent it could not cancel; unpaid, it stays known to the database as replaced", async () => {
    await post(POST, startBody());
    const first = world.db.sessions.get(REQUEST)!.intentId!;
    world.db.depositCents = 5000;
    world.stripe.failures["paymentIntents.cancel"] = [stripeError("StripeConnectionError", "", "down")];
    const second = await post(POST, startBody({}, { expected_deposit: 50 }));
    expect(second.status).toBe(200);
    // It was looked at after the failed cancel (not assumed dead)…
    expect(world.stripe.calls.filter((c) => c.op === "paymentIntents.retrieve" && c.params === first)).toHaveLength(1);
    // …and the database still ties it to this checkout, so a late payment is refunded by the webhook path.
    expect((await world.db.rpc("pay_payment_by_intent", { p_intent_id: first })).data).toMatchObject({ type: "checkout", superseded: true });
  });

  it("answers CS006 without `refunded` for a checkout that was closed", async () => {
    await post(POST, startBody());
    world.db.sessions.get(REQUEST)!.status = "failed";
    const res = await post(POST, startBody());
    expect([res.status, res.json.code]).toEqual([409, "CS006"]);
    expect(res.json).not.toHaveProperty("refunded");
  });

  it("accepts a location signed by /api/geocode when the secret was saved with a trailing newline", async () => {
    vi.stubEnv("GEOCODE_SIGNING_SECRET", `  ${SECRETS.signing}\n`);
    vi.stubEnv("GEOAPIFY_API_KEY", "geo-key");
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ results: [{ formatted: PLACE.label, lat: PLACE.lat, lon: PLACE.lng, result_type: "building", rank: { confidence: 1 } }] })));
    const { GET } = await import("../../geocode/route");
    const found = await GET(new Request("http://localhost/api/geocode?q=410%20E%20Cross", { headers: { Authorization: `Bearer good-${ALEX}` } }));
    const { results } = (await found.json()) as { results: { token: string }[] };
    const res = await post(POST, startBody({ location_token: results[0].token }));
    expect(res.status).toBe(200);
    expect(world.db.last("pay_prepare_checkout")!.p_payload).toMatchObject({ p_address: PLACE.label });
    vi.unstubAllGlobals();
  });

  it("makes a new intent when the stored one was cancelled in Stripe", async () => {
    const first = await post(POST, startBody());
    [...world.stripe.intents.values()][0].status = "canceled";
    const second = await post(POST, startBody());
    expect(second.status).toBe(200);
    expect(second.json.client_secret).not.toBe(first.json.client_secret);
  });

  it("finishes the booking instead of charging again when the request was already paid", async () => {
    await post(POST, startBody());
    const intent = world.db.sessions.get(REQUEST)!.intentId!;
    world.stripe.confirm(intent);
    const res = await post(POST, startBody());
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ job_id: world.db.jobs[0].id });
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
    // …and from then on the database answers for it.
    expect((await post(POST, startBody())).json).toEqual({ job_id: world.db.jobs[0].id });
    expect(world.db.jobs).toHaveLength(1);
  });

  it("answers 202 while an earlier payment for the request is still settling", async () => {
    await post(POST, startBody());
    world.stripe.confirm(world.db.sessions.get(REQUEST)!.intentId!, "processing");
    const res = await post(POST, startBody());
    expect(res.status).toBe(202);
    expect(res.json).toEqual({ status: "processing", retry_after_ms: expect.any(Number) });
    expect(world.db.jobs).toHaveLength(0);
  });

  it("passes on the database's own refusals and nothing else", async () => {
    world.db.depositCents = 5000; // the customer saw $45
    const changed = await post(POST, startBody());
    expect([changed.status, changed.json.code]).toEqual([409, "CS001"]);
    expect(changed.json).not.toHaveProperty("refunded"); // nothing was charged at this stage
    expect(world.stripe.calls).toEqual([]);

    world.db.depositCents = 4500;
    world.db.broken.add("pay_prepare_checkout");
    const down = await post(POST, startBody());
    expect([down.status, down.json.code]).toEqual([502, "unavailable"]);
    expect(down.text).not.toContain("boom");
  });

  it("shows Stripe's card message but never an internal Stripe error", async () => {
    world.stripe.failures["paymentIntents.create"] = [stripeError("StripeAuthenticationError", "api_key_expired", "Expired API Key provided")];
    const down = await post(POST, startBody());
    expect([down.status, down.json.code]).toEqual([502, "unavailable"]);
    expect(down.text).not.toContain("API Key");

    world.stripe.failures["paymentIntents.create"] = [cardError("card_declined", "Your card was declined.")];
    const declined = await post(POST, startBody({ request_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }));
    expect([declined.status, declined.json]).toEqual([402, { error: "Your card was declined.", code: "card_error" }]);
  });

  it("limits how often one user can start", async () => {
    let last = 200;
    for (let i = 0; i < 41; i++) last = (await post(POST, startBody())).status;
    expect(last).toBe(429);
    expect((await post(POST, startBody(), { user: BLAKE })).status).not.toBe(429);
  });
});

describe("POST /api/checkout/start with the card on file", () => {
  let COMPLETE: (r: Request) => Promise<Response>;
  beforeEach(async () => {
    COMPLETE = (await import("../complete/route")).POST;
  });
  /** A customer who booked before: a card attached in Stripe, the same card on their profile. */
  function onFile(user: string = ALEX, customer = "cus_saved", card: { brand: string; last4: string; wallet?: { type: string } } = { brand: "visa", last4: "4242" }) {
    const saved = world.stripe.customerWithCard(customer, card);
    world.db.stripeCustomers.set(user, customer);
    world.db.cards.set(user, { brand: card.brand, last4: card.last4, consent: true });
    return saved.paymentMethod;
  }
  const saved = (over: Record<string, unknown> = {}) => startBody({ use_saved_card: true, ...over });
  const confirms = () => world.stripe.calls.filter((c) => c.op === "paymentIntents.confirm" || c.op === "setupIntents.confirm");

  it("charges the card Stripe has for this user's customer, on-session, for the database's deposit, and books", async () => {
    const pm = onFile();
    const res = await post(POST, saved());
    expect([res.status, res.json]).toEqual([200, { job_id: world.db.jobs[0].id }]);
    // The same intent as a typed-card checkout: same parameters, same idempotency key, attached the same way.
    const created = world.stripe.last("paymentIntents.create")!;
    expect(created.params).toEqual({
      amount: 4500,
      currency: "usd",
      customer: "cus_saved",
      setup_future_usage: "off_session",
      allowed_payment_method_types: ["card"],
      metadata: { checkout_session: REQUEST, user: ALEX },
    });
    expect(created.opts).toEqual({ idempotencyKey: `checkout:${REQUEST}:4500` });
    expect(world.db.count("pay_attach_checkout_intent")).toBe(1);
    // Confirmed with the customer present: no off_session, and any bank check goes to Stripe.js.
    const intent = world.db.jobs[0].intent;
    expect(confirms().map((c) => c.params)).toEqual([{ id: intent, payment_method: pm, use_stripe_sdk: true }]);
    expect(world.db.jobs[0]).toMatchObject({ amountCents: 4500, brand: "visa", last4: "4242", request: REQUEST });
    expect(res.text).not.toContain(pm);
  });

  it("takes nothing about the card or the amount from the request", async () => {
    const pm = onFile();
    const theirs = world.stripe.customerWithCard("cus_other").paymentMethod;
    const res = await post(POST, saved({ payment_method: theirs, saved_card: { id: theirs, last4: "4242" }, customer: "cus_other", amount: 1, deposit_cents: 1 }));
    expect(res.status).toBe(200);
    expect(confirms().map((c) => c.params)).toEqual([{ id: world.db.jobs[0].intent, payment_method: pm, use_stripe_sdk: true }]);
    expect(world.stripe.intents.get(world.db.jobs[0].intent)).toMatchObject({ amount: 4500, customer: "cus_saved" });
  });

  it("still needs the consent box and a boolean choice", async () => {
    onFile();
    const unticked = await post(POST, saved({ consent: false }));
    expect([unticked.status, unticked.json.code]).toEqual([400, "consent_required"]);
    for (const use_saved_card of ["true", 1, null, { yes: true }]) expect((await post(POST, saved({ use_saved_card }))).status).toBe(400);
    expect(world.stripe.calls).toEqual([]);
    expect(world.db.calls).toEqual([]);
  });

  it("hands a bank check (3-D Secure) to the browser and books only after it passed", async () => {
    onFile();
    world.stripe.onSession = () => "requires_action";
    const res = await post(POST, saved());
    const intent = world.db.sessions.get(REQUEST)!.intentId!;
    expect([res.status, res.json]).toEqual([
      200,
      {
        client_secret: `${intent}_secret_x`,
        intent_type: "payment",
        deposit: 45,
        deposit_cents: 4500,
        quote: expect.any(Object),
        next_action: "authenticate",
        saved_card: { brand: "visa", last4: "4242" },
      },
    ]);
    expect(world.stripe.intents.get(intent)!.next_action).toEqual({ type: "use_stripe_sdk" });
    expect(world.db.jobs).toHaveLength(0);
    const early = await post(COMPLETE, { request_id: REQUEST });
    expect([early.status, early.json.code]).toEqual([409, "payment_incomplete"]);

    world.stripe.authenticate(intent);
    const done = await post(COMPLETE, { request_id: REQUEST });
    expect([done.status, done.json]).toEqual([200, { job_id: world.db.jobs[0].id }]);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
  });

  it("asks again on the same intent after a refresh in the middle of the bank check", async () => {
    onFile();
    world.stripe.onSession = () => "requires_action";
    const first = await post(POST, saved());
    const again = await post(POST, saved());
    expect(again.json).toEqual(first.json);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
    expect(world.db.jobs).toHaveLength(0);
  });

  it("after a failed bank check the same checkout takes a typed card", async () => {
    onFile();
    world.stripe.onSession = () => "requires_action";
    const first = await post(POST, saved());
    const intent = world.db.sessions.get(REQUEST)!.intentId!;
    world.stripe.authenticate(intent, false);
    const unpaid = await post(COMPLETE, { request_id: REQUEST });
    expect([unpaid.status, unpaid.json.code]).toEqual([409, "payment_incomplete"]);
    const typed = await post(POST, startBody());
    expect(typed.json.client_secret).toBe(first.json.client_secret);
    expect(typed.json).not.toHaveProperty("next_action");
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
  });

  it("a decline answers 402 with the bank's sentence and leaves the same checkout open for a typed card", async () => {
    onFile();
    world.stripe.onSession = () => {
      throw cardError("card_declined", "Your card has insufficient funds.");
    };
    const declined = await post(POST, saved());
    expect([declined.status, declined.json]).toEqual([402, { error: "Your card has insufficient funds.", code: "card_error" }]);
    expect(world.db.jobs).toHaveLength(0);
    expect(world.db.sessions.get(REQUEST)!.status).toBe("open");

    // Same request id, no saved card this time: the same intent comes back for the card form.
    const intent = world.db.sessions.get(REQUEST)!.intentId!;
    const typed = await post(POST, startBody());
    expect([typed.status, typed.json.client_secret]).toEqual([200, `${intent}_secret_x`]);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
    world.stripe.confirm(intent, "succeeded", { brand: "mastercard", last4: "4444" });
    expect((await post(COMPLETE, { request_id: REQUEST })).status).toBe(200);
    expect(world.db.jobs).toHaveLength(1);
    expect(world.db.jobs[0]).toMatchObject({ intent, last4: "4444" });
  });

  it("refuses, charging nothing, when the card was removed in Stripe behind the app's back", async () => {
    const pm = onFile();
    await world.stripe.paymentMethods.detach(pm);
    const res = await post(POST, saved());
    expect([res.status, res.json]).toEqual([402, { error: "Your saved card can't be used for this payment. Enter a card to continue.", code: "saved_card_unavailable" }]);
    expect(confirms()).toEqual([]);
    expect(world.db.jobs).toHaveLength(0);
    // The checkout is still open under the same request id.
    expect((await post(POST, startBody())).json.client_secret).toMatch(/^pi_\d+_secret_/);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
  });

  it("refuses when the customer no longer exists in Stripe", async () => {
    onFile();
    world.stripe.people.get("cus_saved")!.deleted = true;
    const res = await post(POST, saved());
    expect([res.status, res.json.code]).toEqual([402, "saved_card_unavailable"]);
    expect(confirms()).toEqual([]);
  });

  it.each([
    ["Stripe's card is not the card the app shows (other last four)", { brand: "visa", last4: "1111" }, { brand: "visa", last4: "4242" }],
    ["Stripe's card is not the card the app shows (other brand)", { brand: "mastercard", last4: "4242" }, { brand: "visa", last4: "4242" }],
    ["the profile shows no card at all", { brand: "visa", last4: "4242" }, null],
    ["the saved payment method is a Link account, not a card", { brand: "link", last4: "0000", wallet: { type: "link" } }, { brand: "link", last4: "0000" }],
    ["the saved card sits in a Link wallet", { brand: "visa", last4: "4242", wallet: { type: "link" } }, { brand: "visa", last4: "4242" }],
  ])("never charges when %s", async (_name, inStripe, label) => {
    onFile(ALEX, "cus_saved", inStripe);
    if (label) world.db.cards.set(ALEX, { ...label, consent: true });
    else world.db.cards.delete(ALEX);
    const res = await post(POST, saved());
    expect([res.status, res.json.code]).toEqual([402, "saved_card_unavailable"]);
    expect(confirms()).toEqual([]);
    expect(world.db.jobs).toHaveLength(0);
  });

  it("only ever looks at the signed-in user's own Stripe customer", async () => {
    const alexCard = onFile();
    // Blake has no card; asking for "the saved card" must not find Alex's.
    const res = await post(POST, saved({ request_id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" }), { user: BLAKE });
    expect([res.status, res.json.code]).toEqual([402, "saved_card_unavailable"]);
    expect(confirms()).toEqual([]);
    expect(world.stripe.calls.filter((c) => c.op === "paymentMethods.list").map((c) => (c.params as { customer: string }).customer)).not.toContain("cus_saved");
    expect(world.stripe.attached("cus_saved")).toEqual([alexCard]);
  });

  it("uses the default card when several are attached, and the newest when the default is gone", async () => {
    const first = onFile();
    const newer = world.stripe.attach("cus_saved", { brand: "visa", last4: "4242" });
    world.stripe.onSession = () => "requires_action"; // nothing is booked, so the next request confirms again
    await post(POST, saved());
    expect(confirms()[0].params).toMatchObject({ payment_method: first });
    await world.stripe.paymentMethods.detach(first);
    await post(POST, saved());
    expect(confirms()[1].params).toMatchObject({ payment_method: newer });
  });

  it("books once when the button is pressed twice", async () => {
    onFile();
    const [a, b] = await Promise.all([post(POST, saved()), post(POST, saved())]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(a.json).toEqual(b.json);
    expect(world.db.jobs).toHaveLength(1);
    // Both requests asked Stripe under the same idempotency key, so there is one intent and one charge.
    expect(world.stripe.intents.size).toBe(1);
    expect([...world.stripe.intents.values()].filter((pi) => pi.status === "succeeded")).toHaveLength(1);
    // And a third press after it is booked changes nothing.
    expect((await post(POST, saved())).json).toEqual(a.json);
    expect(world.db.jobs).toHaveLength(1);
  });

  it("when the confirm call itself is lost, answers by what Stripe says happened — never by guessing", async () => {
    onFile();
    world.stripe.failures["paymentIntents.confirm"] = [stripeError("StripeConnectionError", "", "socket hang up")];
    const lost = await post(POST, saved());
    expect([lost.status, lost.json.code]).toEqual([502, "unavailable"]); // not paid, not waiting: the customer may try again
    expect(world.db.jobs).toHaveLength(0);
    const retry = await post(POST, saved());
    expect(retry.status).toBe(200);
    expect(world.db.jobs).toHaveLength(1);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
  });

  it("answers 202 while the bank is still processing the saved-card payment", async () => {
    onFile();
    world.stripe.onSession = () => "processing";
    const res = await post(POST, saved());
    expect([res.status, res.json]).toEqual([202, { status: "processing", retry_after_ms: 2500 }]);
    expect(world.db.jobs).toHaveLength(0);
  });

  it("with nothing due today, confirms the SetupIntent with the card on file", async () => {
    const pm = onFile();
    world.db.depositCents = 0;
    const res = await post(POST, startBody({ use_saved_card: true }, { expected_deposit: 0 }));
    expect(res.status).toBe(200);
    expect(confirms().map((c) => [c.op, c.params])).toEqual([["setupIntents.confirm", { id: world.db.jobs[0].intent, payment_method: pm, use_stripe_sdk: true }]]);
    expect(world.db.jobs[0]).toMatchObject({ amountCents: 0, last4: "4242" });
    expect(world.stripe.count("paymentIntents.create")).toBe(0);
  });

  it("a quote that moved is refused before any card is touched", async () => {
    onFile();
    world.db.depositCents = 5000;
    const res = await post(POST, saved());
    expect([res.status, res.json.code]).toEqual([409, "CS001"]);
    expect(world.stripe.calls).toEqual([]);
  });
});
