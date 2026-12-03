import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALEX, BLAKE, REQUEST, fresh, leaks, post, resetWorld, startBody, stripeError, world } from "@/lib/payments/testing/harness";

vi.mock("stripe", async () => (await import("@/lib/payments/testing/harness")).stripeModule());
vi.mock("@supabase/supabase-js", async () => (await import("@/lib/payments/testing/harness")).supabaseModule());

type Handler = (r: Request) => Promise<Response>;
let POST: Handler;
let START: Handler;
let WEBHOOK: Handler;
beforeEach(async () => {
  resetWorld();
  POST = (await fresh(() => import("./route"))).POST;
  START = (await import("../start/route")).POST;
  WEBHOOK = (await import("../../stripe/webhook/route")).POST;
});
afterEach(() => {
  expect(leaks()).toEqual([]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Start a checkout and return its intent id (not yet paid). */
async function started() {
  expect((await post(START, startBody())).status).toBe(200);
  return world.db.sessions.get(REQUEST)!.intentId!;
}
const complete = (body: unknown = { request_id: REQUEST }, user: string | null = ALEX) => post(POST, body, { user });

describe("POST /api/checkout/complete", () => {
  it.each(["STRIPE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"])("answers 503 without %s", async (name) => {
    vi.stubEnv(name, "");
    expect((await complete()).status).toBe(503);
    expect(world.db.calls).toEqual([]);
  });

  it("needs a session and a uuid", async () => {
    expect((await complete({ request_id: REQUEST }, null)).status).toBe(401);
    for (const request_id of [undefined, 7, "x", `${REQUEST} `]) expect((await complete({ request_id })).status).toBe(400);
    expect(world.db.calls).toEqual([]);
  });

  it("books once Stripe says the deposit was paid, with Stripe's amount and card", async () => {
    const intent = await started();
    const pm = world.stripe.confirm(intent, "succeeded", { brand: "visa", last4: "4242" });
    const res = await complete();
    expect(res.status).toBe(200);
    expect(res.json).toEqual({ job_id: world.db.jobs[0].id });
    expect(world.db.last("pay_finalize_checkout")).toEqual({ p_request_id: REQUEST, p_intent_id: intent, p_amount_cents: 4500, p_card_brand: "visa", p_card_last4: "4242" });
    // The card just used is the one charged later.
    expect(world.stripe.people.get("cus_1")!.invoice_settings).toEqual({ default_payment_method: pm });
  });

  it("tells the database the money is in, as its own call, just before finalize and with the same values", async () => {
    const intent = await started();
    world.stripe.confirm(intent);
    const order: string[] = [];
    world.db.onCall = (fn) => order.push(fn);
    await complete();
    // …and only after the booking, the read that decides whether this card replaces the others.
    expect(order).toEqual(["pay_checkout", "pay_mark_checkout_paid", "pay_finalize_checkout", "pay_customer"]);
    expect(world.db.last("pay_mark_checkout_paid")).toEqual(world.db.last("pay_finalize_checkout"));
    expect(world.db.last("pay_mark_checkout_paid")).toEqual({ p_request_id: REQUEST, p_intent_id: intent, p_amount_cents: 4500, p_card_brand: "visa", p_card_last4: "4242" });
  });

  it("leaves the checkout marked paid when finalize dies, and finishes on the next call without marking twice over", async () => {
    world.stripe.confirm(await started());
    world.db.finalizeBroken = true;
    const res = await complete();
    expect([res.status, res.json.code]).toEqual([502, "unavailable"]);
    expect(world.db.sessions.get(REQUEST)!.status).toBe("paid"); // the database's sweep can now book or refund it
    expect(world.db.jobs).toHaveLength(0);
    // While it is paid-but-unbooked, start must finish it — never offer a second payment.
    const again = await post(START, startBody());
    expect([again.status, again.json.code]).toEqual([502, "unavailable"]);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
    world.db.finalizeBroken = false;
    const viaStart = await post(START, startBody());
    expect([viaStart.status, viaStart.json]).toEqual([200, { job_id: world.db.jobs[0].id }]);
    expect((await complete()).json).toEqual(viaStart.json);
    expect(world.db.jobs).toHaveLength(1);
    expect(world.stripe.count("paymentIntents.create")).toBe(1);
  });

  it("repeats the mark harmlessly and never marks an unpaid or already booked checkout", async () => {
    const intent = await started();
    await complete(); // not paid
    expect(world.db.count("pay_mark_checkout_paid")).toBe(0);
    world.stripe.confirm(intent);
    world.db.finalizeBroken = true;
    await complete();
    await complete();
    expect(world.db.count("pay_mark_checkout_paid")).toBe(2);
    expect(world.db.sessions.get(REQUEST)!.status).toBe("paid");
    world.db.finalizeBroken = false;
    await complete();
    await complete(); // booked: answered from pay_checkout alone
    expect(world.db.count("pay_mark_checkout_paid")).toBe(3);
    expect(world.db.jobs).toHaveLength(1);
  });

  it("still books when the mark itself fails", async () => {
    world.stripe.confirm(await started());
    world.db.broken.add("pay_mark_checkout_paid");
    expect((await complete()).status).toBe(200);
    expect(world.db.jobs).toHaveLength(1);
  });

  it("never believes the browser about payment", async () => {
    const intent = await started();
    const res = await complete({ request_id: REQUEST, status: "succeeded", paid: true, amount: 4500, intent_id: intent, job_id: "x" });
    expect([res.status, res.json.code]).toEqual([409, "payment_incomplete"]);
    expect(world.db.count("pay_finalize_checkout")).toBe(0);
    expect(world.db.count("pay_mark_checkout_paid")).toBe(0);
    expect(world.db.jobs).toHaveLength(0);
  });

  it("answers the same job however often it is replayed", async () => {
    world.stripe.confirm(await started());
    const first = await complete();
    const again = await complete();
    const both = await Promise.all([complete(), complete()]);
    for (const r of [again, ...both]) expect([r.status, r.json]).toEqual([200, first.json]);
    expect(world.db.jobs).toHaveLength(1);
    expect(world.stripe.made).toHaveLength(0);
  });

  it("hides unknown checkouts and other users' checkouts alike", async () => {
    world.stripe.confirm(await started());
    const other = await complete({ request_id: REQUEST }, BLAKE);
    const unknown = await complete({ request_id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" });
    expect([other.status, other.json]).toEqual([404, unknown.json]);
    expect(unknown.status).toBe(404);
    expect(world.db.count("pay_finalize_checkout")).toBe(0);
    expect(world.db.jobs).toHaveLength(0);
  });

  it("answers from the database alone once the checkout is booked", async () => {
    world.stripe.confirm(await started());
    const first = await complete();
    const stripeCalls = world.stripe.calls.length;
    const finalized = world.db.count("pay_finalize_checkout");
    expect((await complete()).json).toEqual(first.json);
    expect(world.db.last("pay_checkout")).toEqual({ p_user: ALEX, p_request_id: REQUEST });
    expect(world.stripe.calls.length).toBe(stripeCalls);
    expect(world.db.count("pay_finalize_checkout")).toBe(finalized);
  });

  it.each(["open", "paid", "expired"] as const)("books a paid checkout whose session is %s", async (status) => {
    world.stripe.confirm(await started());
    world.db.sessions.get(REQUEST)!.status = status;
    const res = await complete();
    expect([res.status, res.json]).toEqual([200, { job_id: world.db.jobs[0].id }]);
  });

  it.each(["open", "paid", "expired"] as const)("does not book an unpaid checkout whose session is %s", async (status) => {
    await started();
    world.db.sessions.get(REQUEST)!.status = status;
    const res = await complete();
    expect([res.status, res.json.code]).toEqual([409, "payment_incomplete"]);
    expect(world.db.count("pay_finalize_checkout")).toBe(0);
  });

  it("answers payment_incomplete before any intent exists, and CS006 for a closed checkout without one", async () => {
    const session = { user: ALEX, status: "open" as const, depositCents: 4500, intentId: null, superseded: [], jobId: null, payload: {} };
    world.db.sessions.set(REQUEST, session);
    expect((await complete()).json.code).toBe("payment_incomplete");
    world.db.sessions.set(REQUEST, { ...session, status: "failed" });
    const closed = await complete();
    expect([closed.status, closed.json.code]).toEqual([409, "CS006"]);
    expect(closed.json).not.toHaveProperty("refunded");
    expect(world.stripe.calls).toEqual([]);
    expect(world.db.count("pay_finalize_checkout")).toBe(0);
  });

  it("answers 404 when the database says booked but the job is gone", async () => {
    world.stripe.confirm(await started());
    await complete();
    world.db.sessions.get(REQUEST)!.jobId = null;
    const res = await complete();
    expect([res.status, res.json.code]).toEqual([404, "not_found"]);
    expect(world.db.jobs).toHaveLength(1);
  });

  it("answers 202 while the bank is still settling, then books", async () => {
    const intent = await started();
    world.stripe.confirm(intent, "processing");
    const waiting = await complete();
    expect(waiting.status).toBe(202);
    expect(waiting.json).toEqual({ status: "processing", retry_after_ms: expect.any(Number) });
    expect(world.db.jobs).toHaveLength(0);
    world.stripe.confirm(intent);
    expect((await complete()).status).toBe(200);
  });

  it("refunds in full and answers 409 CS001 when the quote changed after payment", async () => {
    const intent = await started();
    world.stripe.confirm(intent);
    world.db.priceMoved = true;
    const res = await complete();
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: "CS001", refunded: true });
    expect(world.db.jobs).toHaveLength(0);
    // The refund is the database's task, sent with the database's amount and key.
    const refund = world.stripe.last("refunds.create")!;
    expect(refund.params).toMatchObject({ payment_intent: intent, amount: 4500 });
    expect(refund.opts).toMatchObject({ idempotencyKey: `refund:checkout:${intent}` });
    expect(world.db.tasks[0]).toMatchObject({ kind: "refund", status: "done", result: { ok: true, reference: expect.stringMatching(/^re_/) } });

    // Asking again cannot book the refunded payment or refund twice — even if the price moves back.
    world.db.priceMoved = false;
    const again = await complete();
    expect([again.status, again.json.code]).toEqual([409, "CS001"]);
    expect(world.db.jobs).toHaveLength(0);
    expect(world.stripe.made).toHaveLength(1);
    // …and start says the checkout is over.
    const restart = await post(START, startBody());
    expect([restart.status, restart.json.code]).toEqual([409, "CS006"]);
  });

  it("never books a payment that was refunded outside the app", async () => {
    const intent = await started();
    world.stripe.confirm(intent);
    await world.stripe.refunds.create({ payment_intent: intent, amount: 4500 }); // by hand, in the dashboard
    const res = await complete();
    expect([res.status, res.json.code, res.json.refunded]).toEqual([409, "CS001", true]);
    // The database is told, with what Stripe still holds (nothing): it closes the checkout itself.
    expect(world.db.last("pay_mark_checkout_paid")).toMatchObject({ p_intent_id: intent, p_amount_cents: 0 });
    expect(world.db.last("pay_finalize_checkout")).toMatchObject({ p_intent_id: intent, p_amount_cents: 0 });
    expect(world.db.sessions.get(REQUEST)!.status).toBe("failed");
    expect(world.db.tasks).toHaveLength(0); // nothing left to refund
    expect(world.db.jobs).toHaveLength(0);
    expect((await complete()).json).toMatchObject({ code: "CS001", refunded: true });
  });

  describe("an earlier intent of the same checkout was paid (two tabs)", () => {
    /** Tab A pays pi_1; tab B calls start with another deposit. Returns pi_1. */
    async function twoTabs(status = "succeeded") {
      const first = await started();
      world.stripe.confirm(first, status);
      world.db.depositCents = 5000;
      const tabB = await post(START, startBody({}, { expected_deposit: 50 }));
      return { first, tabB };
    }

    it("tells tab A its payment was refunded — never 'not completed' — and leaves the checkout usable", async () => {
      const { first, tabB } = await twoTabs();
      expect(tabB.json).toMatchObject({ code: "CS001", refunded: true, reason: "This payment was replaced by a newer one" });
      // As in the SQL: the session stays open, without a current intent.
      expect(world.db.sessions.get(REQUEST)).toMatchObject({ status: "open", intentId: null, superseded: [first] });

      const tabA = await complete();
      expect(tabA.status).toBe(409);
      expect(tabA.json).toMatchObject({ code: "CS001", refunded: true, reason: "This payment was replaced by a newer one" });
      expect((await complete()).json).toMatchObject({ code: "CS001", refunded: true });
      expect(world.db.tasks).toHaveLength(1); // one refund, however often anyone asks
      expect(world.stripe.made).toHaveLength(1);
      expect(world.db.jobs).toHaveLength(0);

      // Tab B carries on: a new intent for the new deposit, paid and booked once.
      const again = await post(START, startBody({}, { expected_deposit: 50 }));
      expect(again.status).toBe(200);
      world.stripe.confirm(world.db.sessions.get(REQUEST)!.intentId!);
      const booked = await complete();
      expect([booked.status, booked.json]).toEqual([200, { job_id: world.db.jobs[0].id }]);
      expect(world.db.jobs[0].amountCents).toBe(5000);
      expect(world.stripe.made).toHaveLength(1);
    });

    it("says the refund is on its way when it could not be sent yet", async () => {
      world.stripe.failures["refunds.create"] = [stripeError("StripeConnectionError", "", "down")];
      const { tabB } = await twoTabs();
      expect(tabB.json).toMatchObject({ code: "CS001", refunded: false });
      world.db.tasks[0].status = "queued"; // still to be sent
      world.stripe.failures["refunds.create"] = [stripeError("StripeConnectionError", "", "down")];
      expect((await complete()).json).toMatchObject({ code: "CS001", refunded: false });
      expect(world.db.tasks).toHaveLength(1);
    });

    it("answers 202 while the earlier payment is still with the bank, then CS001 once it lands", async () => {
      const { first, tabB } = await twoTabs("processing");
      expect(tabB.status).toBe(202);
      const waiting = await complete();
      expect(waiting.status).toBe(202);
      expect(waiting.json).toEqual({ status: "processing", retry_after_ms: expect.any(Number) });
      world.stripe.confirm(first);
      const landed = await complete();
      expect([landed.status, landed.json.code, landed.json.refunded]).toEqual([409, "CS001", true]);
      expect(world.db.tasks[0]).toMatchObject({ kind: "refund", payment_intent_id: first, amount_cents: 4500 });
    });

    it("still looks at earlier intents when the current one exists but is unpaid", async () => {
      const { first } = await twoTabs();
      await post(START, startBody({}, { expected_deposit: 50 })); // tab B now has an unpaid pi_2
      expect(world.db.sessions.get(REQUEST)!.intentId).not.toBe(first);
      const tabA = await complete();
      expect(tabA.json).toMatchObject({ code: "CS001", refunded: true });
    });

    it("answers payment_incomplete when no earlier intent holds money", async () => {
      await started();
      world.db.depositCents = 5000;
      await post(START, startBody({}, { expected_deposit: 50 })); // first intent cancelled unpaid, second unpaid
      const res = await complete();
      expect([res.status, res.json.code]).toEqual([409, "payment_incomplete"]);
      expect(world.db.count("pay_finalize_checkout")).toBe(0);
    });

    it("copes with a database that does not report earlier intents yet", async () => {
      world.db.reportsSuperseded = false;
      await twoTabs();
      const res = await complete();
      expect([res.status, res.json.code]).toEqual([409, "payment_incomplete"]);
    });
  });

  it("passes on the database's reason when the refusal is not a price change, and only then", async () => {
    world.stripe.confirm(await started());
    world.db.priceMoved = true;
    world.db.refusal = "That time has already passed. Pick a later time.";
    const res = await complete();
    expect(res.json).toMatchObject({ code: "CS001", refunded: true, reason: "That time has already passed. Pick a later time." });
    expect((await complete()).json.reason).toBe("That time has already passed. Pick a later time."); // replayed from the closed session
  });

  it("sends no reason for a plain price change", async () => {
    world.stripe.confirm(await started());
    world.db.priceMoved = true;
    expect((await complete()).json).not.toHaveProperty("reason");
  });

  it("does not call a partial refund a refund: the rest is queued through the database", async () => {
    const intent = await started();
    world.stripe.confirm(intent);
    await world.stripe.refunds.create({ payment_intent: intent, amount: 1000 }); // $10 of $45 by hand
    world.stripe.failures["refunds.create"] = [stripeError("StripeConnectionError", "", "down")];
    const res = await complete();
    expect(res.status).toBe(409);
    expect(res.json).toMatchObject({ code: "CS001", refunded: false });
    expect(res.json.error).not.toMatch(/in full|has been refunded/);
    expect(world.db.last("pay_finalize_checkout")).toMatchObject({ p_intent_id: intent, p_amount_cents: 3500 });
    expect(world.db.tasks[0]).toMatchObject({ kind: "refund", amount_cents: 3500, payment_intent_id: intent });
    expect(world.db.jobs).toHaveLength(0);
  });

  it("leaves `refunded` out when a $0 checkout cannot be booked: the card was never charged", async () => {
    world.db.depositCents = 0;
    await post(START, startBody({}, { expected_deposit: 0 }));
    world.stripe.confirm(world.db.sessions.get(REQUEST)!.intentId!);
    world.db.priceMoved = true;
    const res = await complete();
    expect([res.status, res.json.code]).toEqual([409, "CS001"]);
    expect(res.json).not.toHaveProperty("refunded");
    expect(res.json.error).toContain("not charged");
    expect(world.db.tasks).toHaveLength(0);
    expect(world.stripe.made).toHaveLength(0);
  });

  it("fails loudly, not with a customer refusal, when a paid intent carries another checkout's id", async () => {
    const intent = await started();
    world.stripe.confirm(intent);
    world.stripe.intents.get(intent)!.metadata = { checkout_session: "ffffffff-ffff-4fff-8fff-ffffffffffff" };
    const res = await complete();
    expect([res.status, res.json.code]).toEqual([500, "server_error"]);
    expect(world.db.count("pay_finalize_checkout")).toBe(0);
  });

  it("still answers CS001 when the refund could not be sent yet", async () => {
    world.stripe.confirm(await started());
    world.db.priceMoved = true;
    world.stripe.failures["refunds.create"] = [stripeError("StripeConnectionError", "", "socket hang up")];
    const res = await complete();
    expect(res.json).toMatchObject({ code: "CS001", refunded: false });
    expect(res.json.error).toContain("is being refunded");
    expect(world.db.tasks[0].status).toBe("processing"); // handed out again later, same key
  });

  it("books exactly once when complete and the webhook race", async () => {
    const intent = await started();
    world.stripe.confirm(intent);
    const { payload, header } = world.stripe.signed({ id: "evt_race", type: "payment_intent.succeeded", data: { object: { id: intent, metadata: {} } } });
    const hook = () => WEBHOOK(new Request("http://localhost/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": header }, body: payload }));
    const [a, b, c] = await Promise.all([complete(), hook(), complete()]);
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(a.json).toEqual(c.json);
    expect(world.db.jobs).toHaveLength(1);
    expect(world.db.count("pay_finalize_checkout")).toBe(3);
  });

  it("books a $0 checkout from its SetupIntent", async () => {
    world.db.depositCents = 0;
    await post(START, startBody({}, { expected_deposit: 0 }));
    const intent = world.db.sessions.get(REQUEST)!.intentId!;
    expect((await complete()).json.code).toBe("payment_incomplete");
    world.stripe.confirm(intent, "succeeded", { brand: "mastercard", last4: "4444" });
    const res = await complete();
    expect(res.status).toBe(200);
    expect(world.db.last("pay_finalize_checkout")).toMatchObject({ p_intent_id: intent, p_amount_cents: 0, p_card_brand: "mastercard", p_card_last4: "4444" });
  });

  it("keeps internal failures internal", async () => {
    world.stripe.confirm(await started());
    world.db.broken.add("pay_finalize_checkout");
    const db = await complete();
    expect([db.status, db.json.code]).toEqual([502, "unavailable"]);
    world.db.broken.clear();
    world.stripe.failures["paymentIntents.retrieve"] = [stripeError("StripeAPIError", "", "internal")];
    const stripe = await complete();
    expect([stripe.status, stripe.json.code]).toEqual([502, "unavailable"]);
    // Nothing was lost: the next call books.
    expect((await complete()).status).toBe(200);
    expect(world.db.jobs).toHaveLength(1);
  });

  describe("one card on file", () => {
    /** Alex booked before with a visa that is still attached and shown on the profile. */
    function onFile() {
      const old = world.stripe.customerWithCard("cus_saved").paymentMethod;
      world.db.stripeCustomers.set(ALEX, "cus_saved");
      world.db.cards.set(ALEX, { brand: "visa", last4: "4242", consent: true });
      return old;
    }

    it("paying with a different card makes it the only card: the old one is detached in Stripe", async () => {
      const old = onFile();
      const intent = await started();
      const fresh = world.stripe.confirm(intent, "succeeded", { brand: "mastercard", last4: "4444" });
      expect((await complete()).status).toBe(200);
      expect(world.stripe.attached("cus_saved")).toEqual([fresh]);
      expect(world.stripe.people.get("cus_saved")!.invoice_settings).toEqual({ default_payment_method: fresh });
      expect(world.stripe.calls.filter((c) => c.op === "paymentMethods.detach").map((c) => c.params)).toEqual([old]);
      expect(world.db.cards.get(ALEX)).toMatchObject({ brand: "mastercard", last4: "4444" });
    });

    it("the webhook does the same when the browser never came back, and doing it twice changes nothing", async () => {
      onFile();
      const intent = await started();
      const fresh = world.stripe.confirm(intent, "succeeded", { brand: "mastercard", last4: "4444" });
      const event = world.stripe.signed({ id: "evt_one_card", type: "payment_intent.succeeded", data: { object: { id: intent, metadata: {} } } });
      const hook = await WEBHOOK(new Request("http://localhost/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": event.header }, body: event.payload }));
      expect(hook.status).toBe(200);
      expect(world.stripe.attached("cus_saved")).toEqual([fresh]);
      expect((await complete()).status).toBe(200);
      expect(world.stripe.attached("cus_saved")).toEqual([fresh]);
      expect(world.stripe.count("paymentMethods.detach")).toBe(1);
    });

    it("a late replay of an old checkout never replaces or detaches the card the customer has now", async () => {
      onFile();
      const intent = await started();
      world.stripe.confirm(intent, "succeeded", { brand: "mastercard", last4: "4444" });
      expect((await complete()).status).toBe(200);
      // Later the customer saves another card (as "Update card" would leave things).
      const current = world.stripe.attach("cus_saved", { brand: "amex", last4: "0005" });
      world.stripe.people.get("cus_saved")!.invoice_settings = { default_payment_method: current };
      world.db.cards.set(ALEX, { brand: "amex", last4: "0005", consent: true });
      const detached = world.stripe.count("paymentMethods.detach");
      // The stored request id is asked about again, and Stripe delivers the old payment's event late.
      expect((await complete()).status).toBe(200);
      expect((await post(START, startBody())).json).toEqual({ job_id: world.db.jobs[0].id });
      const event = world.stripe.signed({ id: "evt_late", type: "payment_intent.succeeded", data: { object: { id: intent, metadata: {} } } });
      const hook = await WEBHOOK(new Request("http://localhost/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": event.header }, body: event.payload }));
      expect(hook.status).toBe(200);
      expect(world.db.count("pay_finalize_checkout")).toBe(2); // the late event did go down the booking path
      expect(world.stripe.people.get("cus_saved")!.invoice_settings).toEqual({ default_payment_method: current });
      expect(world.stripe.attached("cus_saved")).toContain(current);
      expect(world.stripe.count("paymentMethods.detach")).toBe(detached);
    });

    it("books all the same when the old card cannot be detached just now", async () => {
      const old = onFile();
      const intent = await started();
      const fresh = world.stripe.confirm(intent, "succeeded", { brand: "mastercard", last4: "4444" });
      world.stripe.failures["paymentMethods.detach"] = [stripeError("StripeAPIError", "api_error", "down", { statusCode: 500 })];
      const res = await complete();
      expect([res.status, res.json]).toEqual([200, { job_id: world.db.jobs[0].id }]);
      expect(world.stripe.people.get("cus_saved")!.invoice_settings).toEqual({ default_payment_method: fresh });
      expect(world.stripe.attached("cus_saved")).toContain(old); // the next save or removal detaches it
    });

    it("paying with the card on file detaches nothing", async () => {
      const old = onFile();
      const res = await post(START, startBody({ use_saved_card: true }));
      expect(res.status).toBe(200);
      expect(world.stripe.attached("cus_saved")).toEqual([old]);
      expect(world.stripe.count("paymentMethods.detach")).toBe(0);
    });
  });
});
