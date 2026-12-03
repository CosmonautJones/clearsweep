import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ALEX, BLAKE, fresh, leaks, post, resetWorld, stripeError, world } from "@/lib/payments/testing/harness";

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

describe("POST /api/payments/card — one card on file", () => {
  /** Saves a card through the route and returns its payment method id. */
  async function save(card = { brand: "visa", last4: "4242" }, user: string = ALEX) {
    const id = idOf((await post(POST, { consent: true }, { user })).json.client_secret);
    const pm = world.stripe.confirm(id, "succeeded", card);
    expect((await post(POST, { setup_intent: id }, { user })).status).toBe(200);
    return pm;
  }

  it("saving a new card detaches the one it replaces", async () => {
    const first = await save();
    expect(world.stripe.attached("cus_1")).toEqual([first]);
    const second = await save({ brand: "mastercard", last4: "4444" });
    expect(world.stripe.attached("cus_1")).toEqual([second]);
    expect(world.stripe.people.get("cus_1")!.invoice_settings).toEqual({ default_payment_method: second });
    expect(world.db.cards.get(ALEX)).toMatchObject({ brand: "mastercard", last4: "4444" });
    // Asking again about the same setup (webhook + browser) detaches nothing more.
    expect(world.stripe.count("paymentMethods.detach")).toBe(1);
  });

  it("the new card is saved even when the old one cannot be detached just now", async () => {
    const first = await save();
    const id = idOf((await post(POST, { consent: true })).json.client_secret);
    const second = world.stripe.confirm(id, "succeeded", { brand: "mastercard", last4: "4444" });
    world.stripe.failures["paymentMethods.detach"] = [stripeError("StripeAPIError", "api_error", "down", { statusCode: 500 })];
    const res = await post(POST, { setup_intent: id });
    expect([res.status, res.json]).toEqual([200, { card: { brand: "mastercard", last4: "4444" } }]);
    expect(world.stripe.people.get("cus_1")!.invoice_settings).toEqual({ default_payment_method: second });
    expect(world.stripe.attached("cus_1")).toContain(first);
  });

  it.each([
    ["a bank account behind Link", { brand: "link", last4: "0000", wallet: { type: "link" } }],
    ["a card kept in a Link wallet", { brand: "visa", last4: "4242", wallet: { type: "link" } }],
  ])("will not put %s on file", async (_name, card) => {
    const id = idOf((await post(POST, { consent: true })).json.client_secret);
    world.stripe.confirm(id, "succeeded", card);
    const res = await post(POST, { setup_intent: id });
    expect([res.status, res.json]).toEqual([409, { error: "Only cards can be saved for later payments.", code: "rejected" }]);
    expect(world.db.cards.size).toBe(0);
    expect(world.stripe.count("customers.update")).toBe(0);
  });
});

describe("POST /api/payments/card {remove: true}", () => {
  async function save(user: string = ALEX) {
    const id = idOf((await post(POST, { consent: true }, { user })).json.client_secret);
    const pm = world.stripe.confirm(id);
    expect((await post(POST, { setup_intent: id }, { user })).status).toBe(200);
    return pm;
  }
  const remove = (user: string | null = ALEX) => post(POST, { remove: true }, { user });
  const order = () => [...world.db.calls.map((c) => c.fn)];

  it("asks the database first, then detaches the card in Stripe, and clears label and consent", async () => {
    const pm = await save();
    const before = world.stripe.calls.length;
    const res = await remove();
    expect([res.status, res.json]).toEqual([200, { removed: true }]);
    expect(world.db.cards.has(ALEX)).toBe(false);
    expect(world.stripe.attached("cus_1")).toEqual([]);
    expect(world.stripe.people.get("cus_1")!.invoice_settings).toEqual({ default_payment_method: null });
    expect(world.db.last("pay_clear_card")).toEqual({ p_user: ALEX });
    expect(world.stripe.calls.slice(before).map((c) => c.op)).toEqual(["paymentMethods.list", "paymentMethods.detach"]);
    expect(world.stripe.last("paymentMethods.detach")!.params).toBe(pm);
    // The Stripe customer itself is kept for the next booking.
    expect(world.db.stripeCustomers.get(ALEX)).toBe("cus_1");
    // A removed card can never be charged again: Stripe refuses a detached payment method.
    const intent = await world.stripe.paymentIntents.create({ amount: 100, currency: "usd", customer: "cus_1", metadata: {}, allowed_payment_method_types: ["card"] });
    await expect(world.stripe.paymentIntents.confirm(intent.id, { payment_method: pm, use_stripe_sdk: true })).rejects.toMatchObject({ code: "payment_method_unexpected_state" });
  });

  it("detaches every card of the customer, not only the default", async () => {
    await save();
    world.stripe.attach("cus_1");
    world.stripe.attach("cus_1", { brand: "amex", last4: "0005" });
    expect((await remove()).status).toBe(200);
    expect(world.stripe.attached("cus_1")).toEqual([]);
  });

  it.each([
    "You have a clean booked. You can remove your card once it is finished and paid.",
    "You have a payment outstanding. You can remove your card once it is paid.",
    "Pause your plan before removing your card.",
    "We are checking a payment made with this card. You can remove it once that is settled.",
  ])("shows the database's refusal word for word and touches nothing: %s", async (message) => {
    const pm = await save();
    world.db.clearRefusal = message;
    const before = world.stripe.calls.length;
    const res = await remove();
    expect([res.status, res.json]).toEqual([409, { error: message, code: "rejected" }]);
    expect(world.stripe.calls.slice(before)).toEqual([]);
    expect(world.stripe.attached("cus_1")).toEqual([pm]);
    expect(world.db.cards.get(ALEX)).toMatchObject({ last4: "4242", consent: true });
  });

  it("is refused while a payment is in progress", async () => {
    const pm = await save();
    world.db.queue({ kind: "balance", customer_id: ALEX, stripe_customer_id: "cus_1" });
    const res = await remove();
    expect([res.status, res.json]).toEqual([409, { error: "A payment is in progress. You can remove your card once it has finished.", code: "rejected" }]);
    expect(world.stripe.attached("cus_1")).toEqual([pm]);
  });

  it("never says removed when Stripe could not detach; the same call again finishes the job", async () => {
    const pm = await save();
    world.stripe.failures["paymentMethods.detach"] = [stripeError("StripeAPIError", "api_error", "down", { statusCode: 500 })];
    const failed = await remove();
    expect([failed.status, failed.json.code]).toEqual([502, "unavailable"]);
    expect(failed.json).not.toHaveProperty("removed");
    expect(world.stripe.attached("cus_1")).toEqual([pm]);
    const again = await remove();
    expect([again.status, again.json]).toEqual([200, { removed: true }]);
    expect(world.stripe.attached("cus_1")).toEqual([]);
  });

  it("answers 5xx and detaches nothing while the database function is not deployed or fails", async () => {
    const pm = await save();
    const before = world.stripe.calls.length;
    world.db.missing.add("pay_clear_card");
    const missing = await remove();
    expect([missing.status, missing.json.code]).toEqual([502, "unavailable"]);
    world.db.missing.clear();
    world.db.broken.add("pay_clear_card");
    const broken = await remove();
    expect([broken.status, broken.json.code]).toEqual([502, "unavailable"]);
    expect(world.stripe.calls.slice(before)).toEqual([]);
    expect(world.stripe.attached("cus_1")).toEqual([pm]);
    expect(world.db.cards.has(ALEX)).toBe(true);
  });

  it("removes only the signed-in user's card", async () => {
    const alex = await save(ALEX);
    await save(BLAKE);
    expect((await remove(BLAKE)).status).toBe(200);
    expect(world.stripe.attached("cus_1")).toEqual([alex]);
    expect(world.db.cards.has(ALEX)).toBe(true);
    expect(world.db.cards.has(BLAKE)).toBe(false);
    // Nothing in the body can point it at somebody else.
    for (const body of [{ remove: true, user: ALEX }, { remove: true, customer: "cus_1" }, { remove: true, payment_method: alex }]) expect((await post(POST, body, { user: BLAKE })).status).toBe(400);
    expect(world.stripe.attached("cus_1")).toEqual([alex]);
  });

  it("is a harmless yes when there is nothing on file, and when the Stripe customer is gone", async () => {
    expect((await remove()).json).toEqual({ removed: true });
    expect(world.stripe.calls).toEqual([]);
    await save();
    world.stripe.people.delete("cus_1");
    expect((await remove()).json).toEqual({ removed: true });
    expect(world.db.cards.has(ALEX)).toBe(false);
  });

  it("needs a session, and exactly {remove: true}", async () => {
    await save();
    expect((await remove(null)).status).toBe(401);
    for (const body of [{ remove: false }, { remove: "true" }, { remove: 1 }, { remove: null }, { remove: true, setup_intent: "seti_1" }, { remove: true, consent: true }]) {
      const res = await post(POST, body);
      expect([res.status, res.json.code]).toEqual([400, "invalid_request"]);
    }
    expect(order()).not.toContain("pay_clear_card");
    expect(world.stripe.count("paymentMethods.detach")).toBe(0);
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
