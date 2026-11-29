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
      automatic_payment_methods: { enabled: true },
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
    expect(made.params).toEqual({ customer: "cus_1", usage: "off_session", automatic_payment_methods: { enabled: true }, allowed_payment_method_types: ["card"], metadata: { checkout_session: REQUEST, user: ALEX } });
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
