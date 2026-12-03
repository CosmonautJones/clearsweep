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

  it("does not swallow a database refusal for a PAID intent: 500, event released, retried until settled", async () => {
    const intent = await paidCheckout();
    const evt = event("payment_intent.succeeded", { id: intent });
    world.db.finalizeRaises = "Checkout not found";
    const failed = await deliver(evt);
    expect(failed.status).toBe(500);
    expect(world.db.events.has(evt.id)).toBe(false);
    expect(world.db.count("pay_forget_stripe_event")).toBe(1);
    // Once the database can answer, Stripe's retry settles the money.
    world.db.finalizeRaises = null;
    expect((await deliver(evt)).json.result).toBe("booked");
  });

  it("marks the checkout paid before finalizing; if finalize dies the mark stays and Stripe is asked to retry", async () => {
    const intent = await paidCheckout();
    const order: string[] = [];
    world.db.onCall = (fn) => order.push(fn);
    world.db.finalizeBroken = true;
    const evt = event("payment_intent.succeeded", { id: intent });
    expect((await deliver(evt)).status).toBe(500);
    expect(order.indexOf("pay_mark_checkout_paid")).toBeGreaterThan(-1);
    expect(order.indexOf("pay_mark_checkout_paid")).toBeLessThan(order.indexOf("pay_finalize_checkout"));
    expect(world.db.sessions.get(REQUEST)!.status).toBe("paid");
    expect(world.db.events.has(evt.id)).toBe(false);
    world.db.finalizeBroken = false;
    expect((await deliver(evt)).json.result).toBe("booked");
    expect(world.db.last("pay_mark_checkout_paid")).toEqual(world.db.last("pay_finalize_checkout"));
    expect(world.db.jobs).toHaveLength(1);
  });

  it("answers 500 for a paid intent that carries another checkout's id", async () => {
    const intent = await paidCheckout();
    world.stripe.intents.get(intent)!.metadata = { checkout_session: "ffffffff-ffff-4fff-8fff-ffffffffffff" };
    const evt = event("payment_intent.succeeded", { id: intent });
    expect((await deliver(evt)).status).toBe(500);
    expect(world.db.events.has(evt.id)).toBe(false);
  });

  it("settles a paid intent that was replaced: the database queues its refund", async () => {
    const first = await paidCheckout();
    world.db.sessions.get(REQUEST)!.superseded.push(first);
    world.db.sessions.get(REQUEST)!.intentId = "pi_newer";
    const res = await deliver(event("payment_intent.succeeded", { id: first }));
    expect(res).toEqual({ status: 200, json: { received: true, result: "not_booked" } });
    expect(world.db.tasks[0]).toMatchObject({ kind: "refund", payment_intent_id: first, amount_cents: 4500 });
    expect(world.db.jobs).toHaveLength(0);
  });

  it("flags disputes and refunds that failed after they were sent, without personal data in the log", async () => {
    const log = vi.mocked(console.error);
    expect((await deliver(event("charge.dispute.created", { id: "dp_1", payment_intent: "pi_77", evidence: { customer_email_address: "alex@example.com" } }))).json.result).toBe("flagged");
    expect(log.mock.calls.at(-1)![0]).toBe("payments: webhook: dispute opened (pi_77)");
    expect((await deliver(event("refund.failed", { id: "re_9", status: "failed", failure_reason: "lost_or_stolen_card" }))).json.result).toBe("flagged");
    expect(log.mock.calls.at(-1)![0]).toBe("payments: webhook: refund failed after it was sent (re_9)");
    expect((await deliver(event("refund.updated", { id: "re_10", status: "failed" }))).json.result).toBe("flagged");
    expect((await deliver(event("charge.refund.updated", { id: "re_11", status: "failed" }))).json.result).toBe("flagged");
    const quiet = log.mock.calls.length;
    expect((await deliver(event("refund.updated", { id: "re_12", status: "succeeded" }))).json.result).toBe("ignored");
    expect(log.mock.calls.length).toBe(quiet);
  });

  it("puts each dispute and bounced refund in the owner's bell, tied to the payment, with no customer data", async () => {
    await deliver(event("charge.dispute.created", { id: "dp_2", payment_intent: "pi_77", amount: 4500, evidence: { customer_email_address: "alex@example.com" } }));
    await deliver(event("refund.failed", { id: "re_20", payment_intent: "pi_78", amount: 2000, status: "failed" }));
    await deliver(event("charge.refund.updated", { id: "re_21", status: "failed", amount: "lots" }));
    await deliver(event("refund.updated", { id: "re_22", payment_intent: "pi_79", status: "succeeded" }));
    expect(world.db.alerts).toEqual([
      { kind: "dispute", intent: "pi_77", amountCents: 4500 },
      { kind: "refund_failed", intent: "pi_78", amountCents: 2000 },
      { kind: "refund_failed", intent: null, amountCents: null },
    ]);
    expect(JSON.stringify(world.db.calls.filter((c) => c.fn === "pay_alert_owner"))).not.toContain("alex@example.com");
  });

  it("keeps answering 200 with a log line when the database has no alert function yet, and retries a real failure", async () => {
    world.db.missing.add("pay_alert_owner");
    const log = vi.mocked(console.error);
    expect(await deliver(event("charge.dispute.created", { id: "dp_3", payment_intent: "pi_80" }))).toEqual({ status: 200, json: { received: true, result: "flagged" } });
    expect(log.mock.calls.at(-1)![0]).toBe("payments: webhook: owner alert skipped, database not updated (PGRST202)");
    world.db.missing.clear();
    world.db.broken.add("pay_alert_owner");
    const evt = event("charge.dispute.created", { id: "dp_4", payment_intent: "pi_81" });
    expect((await deliver(evt)).status).toBeGreaterThanOrEqual(500);
    world.db.broken.clear();
    // The event was released, so Stripe's next delivery is acted on.
    expect((await deliver(evt)).json.result).toBe("flagged");
    expect(world.db.alerts.map((a) => a.intent)).toEqual(["pi_81"]);
  });

  it("names exactly the events the endpoint must be subscribed to, and the checklist lists the same", async () => {
    const { HANDLED_EVENTS } = await import("@/lib/payments/webhook");
    const { readFileSync } = await import("node:fs");
    const doc = readFileSync("scripts/stripe-testmode.md", "utf8");
    for (const name of HANDLED_EVENTS) expect(doc).toContain(`\`${name}\``);
    expect([...HANDLED_EVENTS].sort()).toEqual(
      ["charge.dispute.created", "charge.refund.updated", "charge.refunded", "payment_intent.payment_failed", "payment_intent.succeeded", "refund.failed", "refund.updated", "setup_intent.succeeded"],
    );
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
