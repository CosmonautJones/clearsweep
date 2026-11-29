import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALEX, BLAKE, fresh, leaks, post, resetWorld, world } from "@/lib/payments/testing/harness";

vi.mock("stripe", async () => (await import("@/lib/payments/testing/harness")).stripeModule());
vi.mock("@supabase/supabase-js", async () => (await import("@/lib/payments/testing/harness")).supabaseModule());

type Handler = (r: Request) => Promise<Response>;
let POST: Handler;
let RETRY: Handler;
beforeEach(async () => {
  resetWorld();
  POST = (await fresh(() => import("./route"))).POST;
  RETRY = (await import("../retry/route")).POST;
});
afterEach(() => {
  expect(leaks()).toEqual([]);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const idOf = (secret: unknown) => String(secret).split("_secret_")[0];

describe("POST /api/payments/card", () => {
  it.each(["STRIPE_SECRET_KEY", "SUPABASE_SERVICE_ROLE_KEY"])("answers 503 without %s", async (name) => {
    vi.stubEnv(name, "");
    expect((await post(POST, {})).status).toBe(503);
  });

  it("needs a session", async () => {
    expect((await post(POST, {}, { user: null })).status).toBe(401);
    expect(world.stripe.calls).toEqual([]);
  });

  it("returns a SetupIntent for the user's own Stripe customer, creating it once", async () => {
    const first = await post(POST, {});
    expect(first.status).toBe(200);
    expect(first.json).toEqual({ client_secret: expect.stringMatching(/^seti_\d+_secret_/), intent_type: "setup" });
    expect(world.stripe.last("setupIntents.create")!.params).toEqual({
      customer: "cus_1",
      usage: "off_session",
      allowed_payment_method_types: ["card"],
      metadata: { user: ALEX, purpose: "card_update", consent: "0" },
    });
    expect(world.db.stripeCustomers.get(ALEX)).toBe("cus_1");
    await post(POST, { consent: true });
    expect(world.stripe.count("customers.create")).toBe(1);
    expect(world.stripe.last("setupIntents.create")!.params).toMatchObject({ customer: "cus_1", metadata: { consent: "1" } });
  });

  it.each([
    ["payments are simulated", "simulated", true],
    ["the site is not live", "stripe", false],
    ["neither", "simulated", false],
  ] as const)("creates nothing in Stripe when %s", async (_name, mode, live) => {
    world.db.mode = mode;
    world.db.live = live;
    const res = await post(POST, { consent: true });
    expect([res.status, res.json.code]).toEqual([409, "rejected"]);
    expect(world.stripe.calls).toEqual([]);
    expect(world.db.count("pay_set_customer")).toBe(0);
    expect(world.db.stripeCustomers.size).toBe(0);
  });

  it("does not save a card either when card payments are switched off after the setup began", async () => {
    const id = idOf((await post(POST, { consent: true })).json.client_secret);
    const before = world.stripe.calls.length;
    world.stripe.confirm(id);
    for (const [mode, live] of [["simulated", true], ["stripe", false]] as const) {
      world.db.mode = mode;
      world.db.live = live;
      const res = await post(POST, { setup_intent: id });
      expect([res.status, res.json.code]).toEqual([409, "rejected"]);
    }
    expect(world.db.cards.size).toBe(0);
    expect(world.stripe.calls.slice(before).filter((c) => c.op === "customers.update")).toEqual([]);
  });

  it("saves the confirmed card: default in Stripe first, then brand and last 4 in the database", async () => {
    const id = idOf((await post(POST, { consent: true })).json.client_secret);
    const pending = await post(POST, { setup_intent: id });
    expect([pending.status, pending.json.code]).toEqual([409, "payment_incomplete"]);
    expect(world.db.cards.size).toBe(0);

    const pm = world.stripe.confirm(id, "succeeded", { brand: "mastercard", last4: "4444" });
    const saved = await post(POST, { setup_intent: id });
    expect([saved.status, saved.json]).toEqual([200, { card: { brand: "mastercard", last4: "4444" } }]);
    expect(world.stripe.people.get("cus_1")!.invoice_settings).toEqual({ default_payment_method: pm });
    expect(world.db.cards.get(ALEX)).toEqual({ brand: "mastercard", last4: "4444", consent: true });
    // Again: same answer, nothing new.
    expect((await post(POST, { setup_intent: id })).json).toEqual(saved.json);
  });

  it("answers 202 while the setup is still processing", async () => {
    const id = idOf((await post(POST, {})).json.client_secret);
    world.stripe.confirm(id, "processing");
    expect((await post(POST, { setup_intent: id })).status).toBe(202);
    expect(world.db.cards.size).toBe(0);
  });

  it("will not save a SetupIntent that belongs to someone else, or a malformed id", async () => {
    const id = idOf((await post(POST, {})).json.client_secret);
    world.stripe.confirm(id);
    await post(POST, {}, { user: BLAKE }); // Blake has a customer of their own
    const stolen = await post(POST, { setup_intent: id }, { user: BLAKE });
    expect([stolen.status, stolen.json.code]).toEqual([404, "not_found"]);
    expect(world.db.cards.size).toBe(0);
    for (const setup_intent of ["pi_123", "seti_../x", 5, "", null]) expect((await post(POST, { setup_intent })).status).toBe(400);
    const unknown = await post(POST, { setup_intent: "seti_999" });
    expect(unknown.status).toBe(502); // Stripe's "no such intent" is not explained to the caller
    expect(unknown.text).not.toContain("No such");
  });
});

describe("POST /api/payments/retry", () => {
  const JOB = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

  it("queues the customer's own failed balance", async () => {
    world.db.retryable.set(JOB, ALEX);
    const res = await post(RETRY, { job_id: JOB, amount: 1 });
    expect([res.status, res.json]).toEqual([200, { queued: true }]);
    expect(world.db.last("pay_queue_balance_retry")).toEqual({ p_user: ALEX, p_job_id: JOB });
    expect(world.db.tasks).toHaveLength(1);
  });

  it("hides other people's jobs and explains when there is nothing to retry", async () => {
    world.db.retryable.set(JOB, BLAKE);
    const other = await post(RETRY, { job_id: JOB });
    expect([other.status, other.json.code]).toEqual([404, "not_found"]);
    const nothing = await post(RETRY, { job_id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee" });
    expect([nothing.status, nothing.json]).toEqual([409, { error: "Nothing to retry", code: "rejected" }]);
    expect(world.db.tasks).toHaveLength(0);
  });

  it("passes the database's refusal through word for word (retry cap, payment being checked)", async () => {
    world.db.retryable.set(JOB, ALEX);
    for (const message of ["You have retried this payment 3 times today. Try again tomorrow or contact BrightClean.", "The last charge may have gone through. It has to be checked in Stripe before it can be retried."]) {
      world.db.retryRefusal = message;
      const res = await post(RETRY, { job_id: JOB });
      expect([res.status, res.json]).toEqual([409, { error: message, code: "rejected" }]);
    }
    expect(world.db.tasks).toHaveLength(0);
  });

  it("validates, authenticates and needs its configuration", async () => {
    expect((await post(RETRY, { job_id: "x" })).status).toBe(400);
    expect((await post(RETRY, { job_id: JOB }, { user: null })).status).toBe(401);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    expect((await post(RETRY, { job_id: JOB })).status).toBe(503);
  });
});
