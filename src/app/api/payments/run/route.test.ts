import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { paymentsDb } from "@/lib/payments/db";
import { AUTH_REQUIRED_MESSAGE } from "@/lib/payments/stripe";
import { MAX_TASKS, RUN_BUDGET_MS, TASK_WORST_MS, runTasks } from "@/lib/payments/tasks";
import { ALEX, SECRETS, cardError, fresh, leaks, resetWorld, stripeError, world } from "@/lib/payments/testing/harness";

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

async function run(secret: string | null = SECRETS.payments) {
  const res = await POST(new Request("http://localhost/api/payments/run", { method: "POST", headers: secret ? { "x-payments-secret": secret } : {}, body: "{}" }));
  const text = await res.text();
  world.responses.push(text);
  return { status: res.status, json: JSON.parse(text) as Record<string, unknown> };
}

/** A customer with a card attached in Stripe and the same card on their profile (tasks are Alex's by default). */
function onFile(id = "cus_saved", card: { brand: string; last4: string } = { brand: "visa", last4: "4242" }) {
  const made = world.stripe.customerWithCard(id, card);
  world.db.stripeCustomers.set(ALEX, id);
  world.db.cards.set(ALEX, { brand: card.brand, last4: card.last4, consent: true });
  return made;
}

describe("POST /api/payments/run", () => {
  it.each(["PAYMENTS_SECRET", "STRIPE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY", "NEXT_PUBLIC_SUPABASE_URL"])("answers 503 without %s", async (name) => {
    world.db.queue({ kind: "balance" });
    vi.stubEnv(name, "");
    expect((await run()).status).toBe(503);
    expect(world.db.calls).toEqual([]);
  });

  it("refuses a missing or wrong secret", async () => {
    world.db.queue({ kind: "balance" });
    for (const secret of [null, "", "nope", `${SECRETS.payments}x`, SECRETS.payments.slice(0, -1)]) expect((await run(secret)).status).toBe(401);
    expect(world.db.calls).toEqual([]);
    expect(world.stripe.calls).toEqual([]);
  });

  it("charges the saved card off-session for the database's amount with the database's key", async () => {
    const { customer, paymentMethod } = onFile();
    const task = world.db.queue({ kind: "balance", amount_cents: 13500 });
    const res = await run();
    expect(res).toEqual({ status: 200, json: { processed: 1, succeeded: 1, failed: 0, pending: 0 } });
    const charge = world.stripe.last("paymentIntents.create")!;
    expect(charge.params).toEqual({
      amount: 13500,
      currency: "usd",
      customer,
      payment_method: paymentMethod,
      off_session: true,
      confirm: true,
      allowed_payment_method_types: ["card"],
      payment_method_options: { card: { stored_credential_usage: "unscheduled" } },
      metadata: { task_id: task.task_id, kind: "balance", attempt: task.idempotency_key, job: task.job_id },
    });
    expect(charge.opts).toMatchObject({ idempotencyKey: task.idempotency_key, maxNetworkRetries: 0 });
    expect(task).toMatchObject({ status: "done", result: { ok: true, reference: expect.stringMatching(/^pi_/), error: null } });
  });

  it("builds the request from the claimed task row alone: no env, no clock, no request input", async () => {
    onFile();
    const task = world.db.queue({ kind: "deposit_visit" });
    const sent: string[] = [];
    vi.useFakeTimers();
    for (const [appUrl, at] of [["https://a.example.com", "2026-12-01T00:00:00Z"], ["https://b.example.com", "2026-12-01T09:00:00Z"], ["", "2026-12-01T22:00:00Z"]]) {
      vi.setSystemTime(new Date(at));
      vi.stubEnv("APP_URL", appUrl);
      vi.stubEnv("NEXT_PUBLIC_APP_MODE", appUrl ? "live" : "demo");
      task.status = "queued";
      task.result = undefined;
      await POST(new Request("http://localhost/api/payments/run", { method: "POST", headers: { "x-payments-secret": SECRETS.payments, origin: "https://evil.example", "x-forwarded-host": "evil.example" }, body: JSON.stringify({ return_url: "https://evil.example", amount: 1 }) }));
      const call = world.stripe.last("paymentIntents.create")!;
      sent.push(JSON.stringify([call.params, call.opts?.idempotencyKey]));
      expect(call.params).not.toHaveProperty("return_url");
    }
    vi.useRealTimers();
    expect(new Set(sent).size).toBe(1);
    // …so every re-send was a clean replay of the one charge.
    expect(world.stripe.intents.size).toBe(1);
    expect(task.status).toBe("done");
  });

  it("replays cleanly after the database missed the result, whatever changed in the environment meanwhile", async () => {
    onFile();
    const task = world.db.queue({ kind: "balance" });
    world.db.broken.add("pay_complete_payment_task");
    vi.stubEnv("APP_URL", "https://a.example.com");
    expect((await run()).json).toMatchObject({ pending: 1 });
    world.db.broken.clear();
    task.status = "queued";
    vi.stubEnv("APP_URL", "https://b.example.com");
    expect((await run()).json).toMatchObject({ succeeded: 1 });
    expect(world.stripe.intents.size).toBe(1);
  });

  describe("when Stripe will not replay an attempt (the saved card changed in between)", () => {
    /** First attempt runs, the database never hears, the customer changes card, the task is re-claimed. */
    async function conflicted(first: () => string) {
      const { customer } = onFile();
      const task = world.db.queue({ kind: "balance" });
      world.stripe.offSession = first;
      world.db.broken.add("pay_complete_payment_task");
      await run();
      world.db.broken.clear();
      onFile(customer); // a new default card
      world.stripe.offSession = () => "succeeded";
      task.status = "queued";
      return { task, customer };
    }

    it("finds the first attempt by its key and records that it succeeded — no second charge", async () => {
      const { task, customer } = await conflicted(() => "succeeded");
      expect((await run()).json).toEqual({ processed: 1, succeeded: 1, failed: 0, pending: 0 });
      expect(world.stripe.last("paymentIntents.list")!.params).toEqual({ customer, limit: 100 });
      const [only] = [...world.stripe.intents.values()];
      expect(world.stripe.intents.size).toBe(1);
      expect(only.metadata).toMatchObject({ task_id: task.task_id, attempt: task.idempotency_key });
      expect(task).toMatchObject({ status: "done", result: { ok: true, reference: only.id } });
    });

    it("records the first attempt's decline as a decline", async () => {
      const { task } = await conflicted(() => {
        throw cardError("card_declined", "Your card has insufficient funds.");
      });
      expect((await run()).json).toEqual({ processed: 1, succeeded: 0, failed: 1, pending: 0 });
      expect(task.result).toMatchObject({ ok: false, error: "Your card has insufficient funds.", retryable: true });
      expect(world.stripe.intents.size).toBe(1);
    });

    it("ignores other attempts and other tasks of the same customer, and stays unknown when the attempt is not there", async () => {
      const { task, customer } = await conflicted(() => "succeeded");
      const mine = [...world.stripe.intents.values()][0];
      mine.metadata = { ...mine.metadata, attempt: "task:someone-else:1" };
      await world.stripe.paymentIntents.create({ amount: 13500, currency: "usd", customer, metadata: { task_id: "other-task", attempt: task.idempotency_key } });
      expect((await run()).json).toEqual({ processed: 1, succeeded: 0, failed: 0, pending: 1 });
      expect(world.db.count("pay_complete_payment_task")).toBe(1); // only the broken first call
      expect(task.status).toBe("processing");
    });

    it("stays unknown when the list cannot be read", async () => {
      const { task } = await conflicted(() => "succeeded");
      world.stripe.failures["paymentIntents.list"] = [stripeError("StripeConnectionError", "", "down")];
      expect((await run()).json).toMatchObject({ pending: 1 });
      expect(task.status).toBe("processing");
    });
  });

  it("records a decline with Stripe's message, for the database to retry on its schedule", async () => {
    onFile();
    const task = world.db.queue({ kind: "balance" });
    world.stripe.offSession = () => {
      throw cardError("card_declined", "Your card has insufficient funds.", "pi_declined");
    };
    expect((await run()).json).toEqual({ processed: 1, succeeded: 0, failed: 1, pending: 0 });
    expect(task).toMatchObject({ status: "retry", result: { ok: false, reference: "pi_declined", error: "Your card has insufficient funds.", retryable: true } });
  });

  it("treats a bank challenge as a card problem the customer must fix", async () => {
    onFile();
    const thrown = world.db.queue({ kind: "deposit_visit" });
    const returned = world.db.queue({ kind: "balance" });
    let call = 0;
    world.stripe.offSession = () => {
      if (++call === 1) throw cardError("authentication_required", "This payment requires authentication.", "pi_sca");
      return "requires_action";
    };
    expect((await run()).json).toEqual({ processed: 2, succeeded: 0, failed: 2, pending: 0 });
    expect(thrown.result).toEqual({ ok: false, reference: "pi_sca", error: AUTH_REQUIRED_MESSAGE, retryable: true });
    expect(returned.result).toMatchObject({ ok: false, error: AUTH_REQUIRED_MESSAGE, retryable: true });
    // The intent left waiting for a challenge nobody can answer is cancelled.
    expect([...world.stripe.intents.values()].at(-1)!.status).toBe("canceled");
  });

  it.each([
    ["a dropped connection", stripeError("StripeConnectionError", "", "socket hang up")],
    ["a Stripe 5xx", stripeError("StripeAPIError", "", "internal", { statusCode: 500 })],
    ["a rate limit", stripeError("StripeRateLimitError", "rate_limit", "slow down", { statusCode: 429 })],
    ["a concurrent same-key request", stripeError("StripeInvalidRequestError", "idempotency_key_in_use", "in use", { statusCode: 409 })],
    ["a rejected API key", stripeError("StripeAuthenticationError", "api_key_expired", "expired", { statusCode: 401 })],
  ])("records nothing after %s, then replays the same request instead of charging twice", async (_name, error) => {
    onFile();
    const task = world.db.queue({ kind: "balance" });
    world.stripe.failures["paymentIntents.create"] = [error];
    expect((await run()).json).toEqual({ processed: 1, succeeded: 0, failed: 0, pending: 1 });
    expect(world.db.count("pay_complete_payment_task")).toBe(0);
    expect(task.status).toBe("processing");
    // The database hands it out again later with the same key.
    task.status = "queued";
    expect((await run()).json).toMatchObject({ succeeded: 1 });
    const keys = world.stripe.calls.filter((c) => c.op === "paymentIntents.create").map((c) => c.opts?.idempotencyKey);
    expect(keys).toEqual([task.idempotency_key, task.idempotency_key]);
    expect(world.stripe.intents.size).toBe(1);
  });

  it("does not charge twice when the result could not be recorded", async () => {
    onFile();
    const task = world.db.queue({ kind: "balance" });
    world.db.broken.add("pay_complete_payment_task");
    expect((await run()).json).toMatchObject({ pending: 1 });
    world.db.broken.clear();
    task.status = "queued";
    expect((await run()).json).toMatchObject({ succeeded: 1 });
    expect(world.stripe.intents.size).toBe(1);
    expect(task.status).toBe("done");
  });

  it("fails for good when there is no card or the task is unusable", async () => {
    world.stripe.people.set("cus_empty", { id: "cus_empty", invoice_settings: { default_payment_method: null } });
    const none = world.db.queue({ kind: "balance", stripe_customer_id: null });
    const empty = world.db.queue({ kind: "balance", stripe_customer_id: "cus_empty" });
    const gone = world.db.queue({ kind: "balance", stripe_customer_id: "cus_deleted" });
    const zero = world.db.queue({ kind: "balance", amount_cents: 0 });
    const fraction = world.db.queue({ kind: "balance", amount_cents: 13.5 });
    expect((await run()).json).toEqual({ processed: 5, succeeded: 0, failed: 5, pending: 0 });
    for (const t of [none, empty, gone]) expect(t.result).toMatchObject({ ok: false, error: "No card on file", retryable: false });
    for (const t of [zero, fraction]) expect(t.result).toMatchObject({ ok: false, retryable: false });
    expect(world.stripe.count("paymentIntents.create")).toBe(0);
  });

  it("sends a refund for the task's amount against the task's intent", async () => {
    const { customer } = onFile();
    const paid = await world.stripe.paymentIntents.create({ amount: 9000, currency: "usd", customer, metadata: {} });
    world.stripe.confirm(paid.id);
    const task = world.db.queue({ kind: "refund", amount_cents: 4500, payment_intent_id: paid.id, idempotency_key: "refund:job-1" });
    expect((await run()).json).toEqual({ processed: 1, succeeded: 1, failed: 0, pending: 0 });
    const refund = world.stripe.last("refunds.create")!;
    expect(refund.params).toMatchObject({ payment_intent: paid.id, amount: 4500 });
    expect(refund.opts).toMatchObject({ idempotencyKey: "refund:job-1" });
    expect(task).toMatchObject({ status: "done", result: { ok: true, reference: expect.stringMatching(/^re_/) } });
  });

  it("still refunds when the job and the customer's account are gone", async () => {
    const { customer } = onFile();
    const paid = await world.stripe.paymentIntents.create({ amount: 4500, currency: "usd", customer, metadata: {} });
    world.stripe.confirm(paid.id);
    const orphan = world.db.queue({ kind: "refund", amount_cents: 4500, payment_intent_id: paid.id, customer_id: null, stripe_customer_id: null, job_id: null });
    expect((await run()).json).toEqual({ processed: 1, succeeded: 1, failed: 0, pending: 0 });
    expect(world.stripe.last("refunds.create")).toMatchObject({ params: { payment_intent: paid.id, amount: 4500 }, opts: { idempotencyKey: orphan.idempotency_key } });
    expect(orphan).toMatchObject({ status: "done", result: { ok: true, reference: expect.stringMatching(/^re_/) } });
    expect(world.stripe.count("customers.retrieve")).toBe(0);
  });

  it("never invents an idempotency key: a task without one is failed, not sent", async () => {
    const { customer } = onFile();
    const paid = await world.stripe.paymentIntents.create({ amount: 4500, currency: "usd", customer, metadata: {} });
    world.stripe.confirm(paid.id);
    const before = world.stripe.calls.length;
    const charge = world.db.queue({ kind: "balance", idempotency_key: "" });
    const refund = world.db.queue({ kind: "refund", payment_intent_id: paid.id, idempotency_key: undefined as never });
    expect((await run()).json).toEqual({ processed: 2, succeeded: 0, failed: 2, pending: 0 });
    for (const t of [charge, refund]) expect(t.result).toMatchObject({ ok: false, retryable: false });
    expect(world.stripe.calls.length).toBe(before);
    // Every key Stripe ever saw in a run is one the database issued.
    world.db.queue({ kind: "balance" });
    world.db.queue({ kind: "refund", payment_intent_id: paid.id, amount_cents: 100 });
    await run();
    const issued = new Set(world.db.tasks.map((t) => t.idempotency_key));
    const sent = world.stripe.calls.slice(before).filter((c) => c.op === "paymentIntents.create" || c.op === "refunds.create");
    expect(sent).toHaveLength(2);
    for (const c of sent) expect(issued.has(c.opts!.idempotencyKey!)).toBe(true);
  });

  it("leaves a task whose outcome stays unknown to the database (re-issued, then parked): one attempt per run", async () => {
    onFile();
    const task = world.db.queue({ kind: "balance" });
    world.stripe.failures["paymentIntents.create"] = [stripeError("StripeConnectionError", "", "timeout")];
    expect((await run()).json).toEqual({ processed: 1, succeeded: 0, failed: 0, pending: 1 });
    expect(world.stripe.count("paymentIntents.create")).toBe(1); // no retry loop inside the run
    expect(task.status).toBe("processing");
    expect(task.result).toBeUndefined();
  });

  it("records the existing refund when the charge was already refunded, and fails a refund with nothing to refund", async () => {
    const { customer } = onFile();
    const paid = await world.stripe.paymentIntents.create({ amount: 4500, currency: "usd", customer, metadata: {} });
    world.stripe.confirm(paid.id);
    const by_hand = await world.stripe.refunds.create({ payment_intent: paid.id, amount: 4500 });
    const again = world.db.queue({ kind: "refund", amount_cents: 4500, payment_intent_id: paid.id });
    const nothing = world.db.queue({ kind: "refund", amount_cents: 4500, payment_intent_id: null });
    expect((await run()).json).toEqual({ processed: 2, succeeded: 1, failed: 1, pending: 0 });
    expect(again.result).toMatchObject({ ok: true, reference: by_hand.id });
    expect(nothing.result).toMatchObject({ ok: false, retryable: false });
    expect(world.stripe.made).toHaveLength(1);
  });

  it("handles at most 20 tasks a run, in order", async () => {
    onFile();
    const tasks = Array.from({ length: 23 }, () => world.db.queue({ kind: "balance" }));
    expect((await run()).json).toEqual({ processed: MAX_TASKS, succeeded: 20, failed: 0, pending: 0 });
    expect(tasks.map((t) => t.status)).toEqual([...Array(20).fill("done"), "queued", "queued", "queued"]);
  });

  it("stops at the deadline with nothing left claimed and untouched", async () => {
    onFile();
    const tasks = Array.from({ length: 10 }, () => world.db.queue({ kind: "balance" }));
    let clock = 0;
    world.db.onCall = (fn) => {
      if (fn === "pay_complete_payment_task") clock += 9_000; // every task takes nine seconds
    };
    const deps = { stripe: world.stripe, db: paymentsDb(world.db) };
    const { summary } = await runTasks(deps, { now: () => clock });
    // 0 s, 9 s, 18 s and 27 s leave room for a worst-case task inside 45 s; 36 s does not.
    expect(summary).toEqual({ processed: 4, succeeded: 4, failed: 0, pending: 0 });
    expect(clock + TASK_WORST_MS).toBeGreaterThan(RUN_BUDGET_MS);
    expect(tasks.map((t) => t.status)).toEqual([...Array(4).fill("done"), ...Array(6).fill("queued")]);
    expect(tasks.some((t) => t.status === "processing")).toBe(false);
    expect(world.db.count("pay_claim_payment_tasks")).toBe(4);
  });

  it("answers 500 without details when the queue cannot be read", async () => {
    world.db.broken.add("pay_claim_payment_tasks");
    const res = await run();
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.json)).not.toContain("boom");
  });

  it("answers counts only", async () => {
    onFile();
    world.db.queue({ kind: "balance" });
    expect(Object.keys((await run()).json).sort()).toEqual(["failed", "pending", "processed", "succeeded"]);
  });
});

describe("POST /api/payments/run — only the card the app shows is ever charged", () => {
  const charges = () => world.stripe.calls.filter((c) => c.op === "paymentIntents.create");

  it("charges the card on the profile even when Stripe's default is still the old card", async () => {
    // The customer paid with a new card; making it the default in Stripe failed, so the old one is still default.
    const { customer, paymentMethod: old } = onFile("cus_saved", { brand: "visa", last4: "4242" });
    const current = world.stripe.attach(customer, { brand: "mastercard", last4: "4444" });
    world.db.cards.set(ALEX, { brand: "mastercard", last4: "4444", consent: true });
    const task = world.db.queue({ kind: "balance" });
    expect((await run()).json).toMatchObject({ succeeded: 1 });
    expect(charges().map((c) => (c.params as { payment_method: string }).payment_method)).toEqual([current]);
    expect(world.stripe.people.get(customer)!.invoice_settings).toEqual({ default_payment_method: old });
    expect(task.status).toBe("done");
  });

  it("charges nothing when no attached card is the one shown (other last four, other brand)", async () => {
    onFile("cus_saved", { brand: "visa", last4: "4242" });
    for (const label of [{ brand: "visa", last4: "1111" }, { brand: "mastercard", last4: "4242" }]) {
      world.db.cards.set(ALEX, { ...label, consent: true });
      const task = world.db.queue({ kind: "balance" });
      await run();
      expect(task.result).toMatchObject({ ok: false, error: "No card on file", retryable: false });
    }
    expect(charges()).toEqual([]);
  });

  it("charges nothing after the card was removed, even though the detach never reached Stripe", async () => {
    const { customer, paymentMethod } = onFile();
    world.db.cards.delete(ALEX); // pay_clear_card ran; the Stripe detach answered 502
    expect(world.stripe.attached(customer)).toEqual([paymentMethod]);
    expect(world.stripe.people.get(customer)!.invoice_settings).toEqual({ default_payment_method: paymentMethod });
    const task = world.db.queue({ kind: "deposit_visit" });
    expect((await run()).json).toMatchObject({ failed: 1, succeeded: 0 });
    expect(task.result).toMatchObject({ ok: false, error: "No card on file", retryable: false });
    expect(charges()).toEqual([]);
  });

  it("never charges a Link payment method, nor a customer that is not this user's", async () => {
    world.stripe.customerWithCard("cus_saved", { brand: "visa", last4: "4242", wallet: { type: "link" } });
    world.db.stripeCustomers.set(ALEX, "cus_saved");
    world.db.cards.set(ALEX, { brand: "visa", last4: "4242", consent: true });
    const link = world.db.queue({ kind: "balance" });
    world.stripe.customerWithCard("cus_other");
    const foreign = world.db.queue({ kind: "balance", stripe_customer_id: "cus_other" });
    const nobody = world.db.queue({ kind: "balance", customer_id: null });
    await run();
    for (const t of [link, foreign, nobody]) expect(t.result).toMatchObject({ ok: false, error: "No card on file", retryable: false });
    expect(charges()).toEqual([]);
  });

  it("when the profile cannot be read, sends nothing and leaves the task to be handed out again", async () => {
    onFile();
    const task = world.db.queue({ kind: "balance" });
    world.db.broken.add("pay_customer");
    expect((await run()).json).toMatchObject({ pending: 1, succeeded: 0, failed: 0 });
    expect(task.status).toBe("processing");
    expect(charges()).toEqual([]);
  });

  it("a card swapped between the lookup and the charge is looked up once more and charged once", async () => {
    const { customer, paymentMethod: old } = onFile();
    const task = world.db.queue({ kind: "balance" });
    let fresh = "";
    // Right after the runner read the card list, the customer saves a new card (same label) and the old one is detached.
    const list = world.stripe.paymentMethods.list;
    let swapped = false;
    world.stripe.paymentMethods.list = async (params, opts) => {
      const answer = await list(params, opts);
      if (!swapped) {
        swapped = true;
        fresh = world.stripe.attach(customer, { brand: "visa", last4: "4242" });
        await world.stripe.paymentMethods.detach(old);
      }
      return answer;
    };
    expect((await run()).json).toMatchObject({ succeeded: 1, failed: 0 });
    expect(charges().map((c) => [(c.params as { payment_method: string }).payment_method, c.opts?.idempotencyKey])).toEqual([
      [old, task.idempotency_key],
      [fresh, task.idempotency_key],
    ]);
    expect([...world.stripe.intents.values()].filter((pi) => pi.status === "succeeded")).toHaveLength(1);
    expect(task.result).toMatchObject({ ok: true });
  });

  it("a card swapped for one with a different label mid-run is charged, not reported as 'no card'", async () => {
    const { customer, paymentMethod: old } = onFile();
    const task = world.db.queue({ kind: "balance" });
    let fresh = "";
    // The customer saves a Mastercard right after the runner read the Visa label: the app's label
    // changes with it and the Visa is detached.
    const list = world.stripe.paymentMethods.list;
    let swapped = false;
    world.stripe.paymentMethods.list = async (params, opts) => {
      const answer = await list(params, opts);
      if (!swapped) {
        swapped = true;
        fresh = world.stripe.attach(customer, { brand: "mastercard", last4: "5454" });
        world.db.cards.set(ALEX, { brand: "mastercard", last4: "5454", consent: true });
        await world.stripe.paymentMethods.detach(old);
      }
      return answer;
    };
    expect((await run()).json).toMatchObject({ succeeded: 1, failed: 0 });
    expect(charges().map((c) => (c.params as { payment_method: string }).payment_method)).toEqual([old, fresh]);
    expect(task.result).toMatchObject({ ok: true });
  });

  it("a card that vanished mid-run with nothing to replace it is 'no card', after exactly one more look", async () => {
    const { paymentMethod: old } = onFile();
    const task = world.db.queue({ kind: "balance" });
    const list = world.stripe.paymentMethods.list;
    let gone = false;
    world.stripe.paymentMethods.list = async (params, opts) => {
      const answer = await list(params, opts);
      if (!gone) {
        gone = true;
        await world.stripe.paymentMethods.detach(old);
      }
      return answer;
    };
    await run();
    expect(task.result).toMatchObject({ ok: false, error: "No card on file", retryable: false });
    expect(charges()).toHaveLength(1);
    expect(world.stripe.intents.size).toBe(0);
  });
});
