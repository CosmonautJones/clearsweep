import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALEX, BLAKE, REQUEST, SECRETS, fresh, leaks, post, resetWorld, startBody, world } from "@/lib/payments/testing/harness";

vi.mock("stripe", async () => (await import("@/lib/payments/testing/harness")).stripeModule());
vi.mock("@supabase/supabase-js", async () => (await import("@/lib/payments/testing/harness")).supabaseModule());

type Handler = (r: Request) => Promise<Response>;
let POST: Handler;
let START: Handler;
let CARD: Handler;
beforeEach(async () => {
  resetWorld();
  POST = (await fresh(() => import("./route"))).POST;
  START = (await import("../../checkout/start/route")).POST;
  CARD = (await import("../../payments/card/route")).POST;
  // Building the client is what wires the fake's real signature checker.
  await post(START, {}, { user: null });
});
afterEach(() => {
  expect(leaks()).toEqual([]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

let n = 0;
const event = (type: string, object: Record<string, unknown>, id = `evt_${++n}`) => ({ id, type, data: { object } });
async function deliver(evt: unknown, opts: { secret?: string; header?: string | null; body?: string } = {}) {
  const { payload, header } = world.stripe.signed(evt as Record<string, unknown>, opts.secret);
  const sig = opts.header === undefined ? header : opts.header;
  const res = await POST(new Request("http://localhost/api/stripe/webhook", { method: "POST", headers: sig ? { "stripe-signature": sig } : {}, body: opts.body ?? payload }));
  const text = await res.text();
  world.responses.push(text);
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
}
async function paidCheckout() {
  await post(START, startBody());
  const intent = world.db.sessions.get(REQUEST)!.intentId!;
  world.stripe.confirm(intent);
  return intent;
}

describe("POST /api/stripe/webhook", () => {
  it.each(["STRIPE_WEBHOOK_SECRET", "STRIPE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"])("answers 503 without %s", async (name) => {
    const evt = event("payment_intent.succeeded", { id: "pi_x" });
    const signed = world.stripe.signed(evt);
    vi.stubEnv(name, "");
    const res = await POST(new Request("http://localhost/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": signed.header }, body: signed.payload }));
    expect(res.status).toBe(503);
    expect(world.db.calls).toEqual([]);
  });

  it("answers 400 to a missing, wrong or stale signature and to an altered body, and touches nothing", async () => {
    const intent = await paidCheckout();
    const calls = world.db.calls.length;
    const evt = event("payment_intent.succeeded", { id: intent });
    expect((await deliver(evt, { header: null })).status).toBe(400);
    expect((await deliver(evt, { header: "t=1,v1=deadbeef" })).status).toBe(400);
    expect((await deliver(evt, { secret: "whsec_someone_else" })).status).toBe(400);
    expect((await deliver(evt, { body: JSON.stringify({ ...evt, type: "payment_intent.succeeded", data: { object: { id: "pi_other" } } }) })).status).toBe(400);
    expect((await deliver(evt, { body: "" })).status).toBe(400);
    const old = `t=${Math.floor(Date.now() / 1000) - 3600}`;
    expect((await deliver(evt, { header: world.stripe.signed(evt).header.replace(/t=\d+/, old) })).status).toBe(400);
    expect(world.db.calls.length).toBe(calls);
    expect(world.db.jobs).toHaveLength(0);
  });

  it("books a paid checkout the browser never completed", async () => {
    const intent = await paidCheckout();
    const res = await deliver(event("payment_intent.succeeded", { id: intent, amount_received: 1, metadata: {} }));
    expect(res).toEqual({ status: 200, json: { received: true, result: "booked" } });
    expect(world.db.jobs).toHaveLength(1);
    // Amount and card come from Stripe, read fresh — not from the event body.
    expect(world.db.last("pay_finalize_checkout")).toMatchObject({ p_request_id: REQUEST, p_intent_id: intent, p_amount_cents: 4500, p_card_last4: "4242" });
  });

  it("records the event before acting and does nothing for a duplicate", async () => {
    const intent = await paidCheckout();
    const order: string[] = [];
    world.db.onCall = (fn) => order.push(fn);
    const evt = event("payment_intent.succeeded", { id: intent });
    expect((await deliver(evt)).json.result).toBe("booked");
    expect(order[0]).toBe("pay_record_stripe_event");
    const finalized = world.db.count("pay_finalize_checkout");
    const again = await deliver(evt);
    expect(again).toEqual({ status: 200, json: { received: true, duplicate: true } });
    expect(world.db.count("pay_finalize_checkout")).toBe(finalized);
    expect(world.db.jobs).toHaveLength(1);
  });

  it("releases the event when handling fails, so Stripe's retry is processed", async () => {
    const intent = await paidCheckout();
    const evt = event("payment_intent.succeeded", { id: intent });
    world.db.broken.add("pay_finalize_checkout");
    const failed = await deliver(evt);
    expect(failed.status).toBe(500);
    expect(world.db.events.has(evt.id)).toBe(false);
    expect(world.db.jobs).toHaveLength(0);
    world.db.broken.clear();
    expect(await deliver(evt)).toEqual({ status: 200, json: { received: true, result: "booked" } });
    expect(world.db.jobs).toHaveLength(1);
  });

  it("answers 500 with nothing recorded when the event cannot be recorded", async () => {
    const intent = await paidCheckout();
    world.db.broken.add("pay_record_stripe_event");
    expect((await deliver(event("payment_intent.succeeded", { id: intent }))).status).toBe(500);
    expect(world.db.events.size).toBe(0);
    expect(world.db.jobs).toHaveLength(0);
  });

  it("does not book and does not ask for retries when the quote changed; the refund is queued", async () => {
    const intent = await paidCheckout();
    world.db.priceMoved = true;
    const res = await deliver(event("payment_intent.succeeded", { id: intent }));
    expect(res).toEqual({ status: 200, json: { received: true, result: "not_booked" } });
    expect(world.db.jobs).toHaveLength(0);
    expect(world.stripe.made).toHaveLength(1);
  });

  it("does not book from a succeeded event whose intent is not actually paid", async () => {
    await post(START, startBody());
    const intent = world.db.sessions.get(REQUEST)!.intentId!;
    const res = await deliver(event("payment_intent.succeeded", { id: intent, status: "succeeded", amount_received: 4500 }));
    expect(res.json.result).toBe("not_booked");
    expect(world.db.count("pay_finalize_checkout")).toBe(0);
  });

  it("acknowledges events it does not handle", async () => {
    for (const type of ["charge.refunded", "customer.created", "payment_intent.created"]) {
      expect(await deliver(event(type, { id: "ch_1", payment_intent: "pi_1" }))).toEqual({ status: 200, json: { received: true, result: "ignored" } });
    }
    expect(await deliver(event("payment_intent.succeeded", { id: "pi_unknown", metadata: {} }))).toEqual({ status: 200, json: { received: true, result: "ignored" } });
    expect(world.db.events.size).toBe(4);
  });

  it("records a balance charge the runner never got to report", async () => {
    const task = world.db.queue({ kind: "balance" });
    task.status = "processing";
    const res = await deliver(event("payment_intent.succeeded", { id: "pi_lost", metadata: { task_id: task.task_id } }));
    expect(res.json.result).toBe("payment_recorded");
    expect(task).toMatchObject({ status: "done", result: { ok: true, reference: "pi_lost" } });
  });

  it("marks a waiting balance payment, and leaves a recorded decline alone", async () => {
    world.db.payments.set("pi_wait", { status: "pending", task_id: null });
    world.db.payments.set("pi_failed", { status: "failed", task_id: null });
    world.db.payments.set("pi_late", { status: "pending", task_id: null });
    const failed = { last_payment_error: { message: "Your card has insufficient funds." } };
    expect((await deliver(event("payment_intent.payment_failed", { id: "pi_wait", ...failed }))).json.result).toBe("failure_recorded");
    expect(world.db.last("pay_mark_intent_result")).toEqual({ p_intent_id: "pi_wait", p_ok: false, p_error: "Your card has insufficient funds." });
    expect((await deliver(event("payment_intent.payment_failed", { id: "pi_failed", ...failed }))).json.result).toBe("ignored");
    expect(world.db.count("pay_mark_intent_result")).toBe(1);
    expect((await deliver(event("payment_intent.succeeded", { id: "pi_late" }))).json.result).toBe("payment_recorded");
    expect(world.db.payments.get("pi_late")!.status).toBe("succeeded");
  });

  it("saves an updated card from setup_intent.succeeded, only for the customer it belongs to", async () => {
    const setup = await post(CARD, { consent: true });
    const id = String(setup.json.client_secret).split("_secret_")[0];
    const pm = world.stripe.confirm(id, "succeeded", { brand: "amex", last4: "0005" });
    const res = await deliver(event("setup_intent.succeeded", { id, metadata: { user: ALEX, purpose: "card_update" } }));
    expect(res.json.result).toBe("card_saved");
    expect(world.db.cards.get(ALEX)).toEqual({ brand: "amex", last4: "0005", consent: true });
    expect(world.stripe.people.get("cus_1")!.invoice_settings).toEqual({ default_payment_method: pm });
    // The same intent presented as someone else's changes nothing.
    world.db.stripeCustomers.set(BLAKE, "cus_blake");
    expect((await deliver(event("setup_intent.succeeded", { id, metadata: { user: BLAKE, purpose: "card_update" } }))).json.result).toBe("ignored");
    expect(world.db.cards.has(BLAKE)).toBe(false);
  });

  it("uses the configured secret, not one from the request", async () => {
    const evt = event("payment_intent.created", { id: "pi_1" });
    expect((await deliver(evt, { secret: SECRETS.webhook })).status).toBe(200);
    vi.stubEnv("STRIPE_WEBHOOK_SECRET", "whsec_rotated");
    expect((await deliver(event("payment_intent.created", { id: "pi_1" }), { secret: SECRETS.webhook })).status).toBe(400);
  });
});
