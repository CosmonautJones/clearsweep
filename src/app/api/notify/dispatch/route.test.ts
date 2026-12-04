import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SECRET = "notify-secret-DUMMY-1";
const SERVICE_KEY = "service-role-DUMMY-2";
const VAPID_PRIVATE = "vapid-private-DUMMY-3";
const RESEND_KEY = "re_resend-DUMMY-4";
const ALL_SECRETS = [SECRET, SERVICE_KEY, VAPID_PRIVATE, RESEND_KEY];

type Row = Record<string, unknown>;
interface Db {
  notifications: Row[];
  profiles: Row[];
  push_subscriptions: Row[];
  emails: Record<string, string | null>;
  /** Table (or `table:op`) → make that call fail. */
  fail: Set<string>;
}
let db: Db;
const createClient = vi.fn();
const sendNotification = vi.fn();
const fetchMock = vi.fn();
const getUserById = vi.fn();

/** A tiny in-memory stand-in for the PostgREST query builder: just the calls the dispatcher makes. */
function from(table: keyof Omit<Db, "emails" | "fail">) {
  let op: "select" | "update" | "delete" = "select";
  let patch: Row = {};
  let max = Infinity;
  let sort: { col: string; asc: boolean } | null = null;
  const filters: ((r: Row) => boolean)[] = [];
  const q = {
    select: () => q,
    update: (p: Row) => ((op = "update"), (patch = p), q),
    delete: () => ((op = "delete"), q),
    eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
    is: (c: string, v: unknown) => (filters.push((r) => (r[c] ?? null) === v), q),
    in: (c: string, vs: unknown[]) => (filters.push((r) => vs.includes(r[c])), q),
    gte: (c: string, v: string) => (filters.push((r) => String(r[c]) >= v), q),
    order: (col: string, o: { ascending: boolean }) => ((sort = { col, asc: o.ascending }), q),
    limit: (n: number) => ((max = n), q),
    then: (resolve: (v: { data: Row[] | null; error: { code: string; message: string } | null }) => void) => {
      if (db.fail.has(table) || db.fail.has(`${table}:${op}`))
        return resolve({ data: null, error: { code: "XX000", message: `boom ${SERVICE_KEY}` } });
      let hit = db[table].filter((r) => filters.every((f) => f(r)));
      if (sort) hit = [...hit].sort((a, b) => String(a[sort!.col]).localeCompare(String(b[sort!.col])) * (sort!.asc ? 1 : -1));
      hit = hit.slice(0, max);
      if (op === "update") hit.forEach((r) => Object.assign(r, patch));
      if (op === "delete") db[table] = db[table].filter((r) => !hit.includes(r));
      resolve({ data: hit.map((r) => ({ ...r })), error: null });
    },
  };
  return q;
}

vi.mock("@supabase/supabase-js", () => ({ createClient: (...args: unknown[]) => createClient(...args) }));
vi.mock("web-push", () => ({ sendNotification: (...args: unknown[]) => sendNotification(...args) }));

const NOW = new Date("2026-11-30T15:00:00Z");
const ago = (mins: number) => new Date(NOW.getTime() - mins * 60_000).toISOString();
const JOB = "0b9f6c1e-52a4-4a53-9d3a-0e1f6f2a7c11";

function notification(id: string, user: string, over: Row = {}): Row {
  return {
    id,
    user_id: user,
    job_id: JOB,
    kind: "crew_assigned",
    title: `Title ${id}`,
    body: `Private body ${id}`,
    channels: ["inapp", "push", "email"],
    created_at: ago(2),
    read_at: null,
    delivered_at: null,
    delivery_error: null,
    ...over,
  };
}
const profile = (id: string, role: string, over: Row = {}): Row => ({ id, role, notify_push: true, notify_email: true, ...over });
const sub = (id: string, user: string): Row => ({ id, user_id: user, endpoint: `https://fcm.googleapis.com/fcm/send/${id}-endpoint-token`, p256dh: `p256-${id}`, auth: `auth-${id}` });
const row = (id: string) => db.notifications.find((n) => n.id === id)!;

async function post(headers: Record<string, string> = { "x-notify-secret": SECRET }) {
  const { POST } = await import("./route");
  return POST(new Request("https://clearsweep.example/api/notify/dispatch", { method: "POST", headers, body: "{}" }));
}
const logged = () => JSON.stringify([...vi.mocked(console.error).mock.calls, ...vi.mocked(console.log).mock.calls, ...vi.mocked(console.warn).mock.calls]);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", SERVICE_KEY);
  vi.stubEnv("NOTIFY_SECRET", SECRET);
  vi.stubEnv("NEXT_PUBLIC_VAPID_PUBLIC_KEY", "vapid-public");
  vi.stubEnv("VAPID_PRIVATE_KEY", VAPID_PRIVATE);
  vi.stubEnv("VAPID_SUBJECT", "mailto:ops@brightclean.example");
  vi.stubEnv("RESEND_API_KEY", RESEND_KEY);
  vi.stubEnv("NOTIFY_FROM_EMAIL", "ClearSweep <updates@brightclean.example>");
  vi.stubEnv("APP_URL", "https://app.brightclean.example");
  db = {
    notifications: [],
    profiles: [profile("u-cust", "customer"), profile("u-crew", "crew"), profile("u-owner", "owner"), profile("u-demo", "customer")],
    push_subscriptions: [],
    emails: { "u-cust": "pat@example.com", "u-crew": "jordan@example.com", "u-owner": "boss@example.com", "u-demo": "customer@clearsweep.demo" },
    fail: new Set(),
  };
  getUserById.mockReset().mockImplementation(async (id: string) =>
    id in db.emails ? { data: { user: { id, email: db.emails[id] } }, error: null } : { data: { user: null }, error: { message: "User not found" } },
  );
  createClient.mockReset().mockImplementation(() => ({ from, auth: { admin: { getUserById } } }));
  sendNotification.mockReset().mockResolvedValue({ statusCode: 201 });
  fetchMock.mockReset().mockImplementation(async () => Response.json({ id: "email-id" }));
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("POST /api/notify/dispatch", () => {
  it("answers 401 to a missing or wrong secret and touches nothing", async () => {
    db.notifications = [notification("n1", "u-cust")];
    for (const headers of [{}, { "x-notify-secret": "" }, { "x-notify-secret": "wrong" }, { "x-notify-secret": SECRET + "x" }, { authorization: `Bearer ${SECRET}` }]) {
      const res = await post(headers as Record<string, string>);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual({ error: "Unauthorized" });
    }
    expect(createClient).not.toHaveBeenCalled();
    expect(sendNotification).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(row("n1").delivered_at).toBeNull();
  });

  it("answers 503 when the secret or the service-role key is not configured", async () => {
    vi.stubEnv("NOTIFY_SECRET", "");
    expect((await post()).status).toBe(503);
    expect((await post({ "x-notify-secret": "" })).status).toBe(503);
    vi.stubEnv("NOTIFY_SECRET", SECRET);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
    expect((await post()).status).toBe(503);
    expect(createClient).not.toHaveBeenCalled();
  });

  it("reads its secret and key trimmed, like every other route", async () => {
    vi.stubEnv("NOTIFY_SECRET", `${SECRET}\n`);
    vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", ` ${SERVICE_KEY}\n`);
    expect((await post()).status).toBe(200);
    expect(createClient).toHaveBeenCalledWith("https://example.supabase.co", SERVICE_KEY, expect.anything());
    vi.stubEnv("NOTIFY_SECRET", " \n");
    expect((await post()).status).toBe(503);
  });

  it("creates a server-only service-role client", async () => {
    await post();
    expect(createClient).toHaveBeenCalledWith("https://example.supabase.co", SERVICE_KEY, { auth: expect.objectContaining({ persistSession: false }) });
  });

  it("pushes and emails a notification, then marks it delivered", async () => {
    db.notifications = [notification("n1", "u-cust")];
    db.push_subscriptions = [sub("s1", "u-cust"), sub("s2", "u-cust"), sub("s9", "u-crew")];
    const res = await post();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toEqual({ processed: 1, pushed: 1, emailed: 1, texted: 0, failed: 0 });

    expect(sendNotification).toHaveBeenCalledTimes(2);
    const [target, payload, options] = sendNotification.mock.calls[0];
    expect(target).toEqual({ endpoint: "https://fcm.googleapis.com/fcm/send/s1-endpoint-token", keys: { p256dh: "p256-s1", auth: "auth-s1" } });
    expect(JSON.parse(payload)).toEqual({ title: "Title n1", body: "Private body n1", url: `/customer/jobs/${JOB}`, tag: "n1" });
    expect(options.vapidDetails).toEqual({ subject: "mailto:ops@brightclean.example", publicKey: "vapid-public", privateKey: VAPID_PRIVATE });
    expect(options.timeout).toBe(8000);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.resend.com/emails");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe(`Bearer ${RESEND_KEY}`);
    expect(init.headers["Idempotency-Key"]).toBe("clearsweep-notification-n1");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    const mail = JSON.parse(init.body);
    expect(mail.from).toBe("ClearSweep <updates@brightclean.example>");
    expect(mail.to).toEqual(["pat@example.com"]);
    expect(mail.subject).toBe("Title n1");
    expect(mail.html).toContain(`href="https://app.brightclean.example/customer/jobs/${JOB}"`);
    expect(mail.text).toContain("Private body n1");

    expect(row("n1").delivered_at).toBe(NOW.toISOString());
    expect(row("n1").delivery_error).toBeNull();
  });

  it("links each role to its own job screen", async () => {
    db.notifications = [notification("n1", "u-crew"), notification("n2", "u-owner"), notification("n3", "u-owner", { job_id: null })];
    db.push_subscriptions = [sub("s1", "u-crew"), sub("s2", "u-owner")];
    await post();
    const urls = sendNotification.mock.calls.map((c) => JSON.parse(c[1]).url).sort();
    expect(urls).toEqual(["/crew/jobs/" + JOB, "/owner", "/owner/jobs?job=" + JOB].sort());
    const links = fetchMock.mock.calls.map((c) => /href="([^"]+)"/.exec(JSON.parse(c[1].body).html)![1]).sort();
    expect(links).toEqual([`https://app.brightclean.example/crew/jobs/${JOB}`, "https://app.brightclean.example/owner", `https://app.brightclean.example/owner/jobs?job=${JOB}`].sort());
  });

  it("respects the notification's channels and the recipient's notify_push / notify_email", async () => {
    db.profiles = [profile("u-nopush", "customer", { notify_push: false }), profile("u-nomail", "customer", { notify_email: false }), profile("u-cust", "customer")];
    db.emails = { "u-nopush": "a@example.com", "u-nomail": "b@example.com", "u-cust": "c@example.com" };
    db.push_subscriptions = [sub("s1", "u-nopush"), sub("s2", "u-nomail"), sub("s3", "u-cust")];
    db.notifications = [
      notification("n1", "u-nopush", { created_at: ago(5) }),
      notification("n2", "u-nomail", { created_at: ago(4) }),
      notification("n3", "u-cust", { channels: ["inapp", "push"], created_at: ago(3) }),
      notification("n4", "u-cust", { channels: ["inapp"], created_at: ago(2) }),
    ];
    expect(await (await post()).json()).toEqual({ processed: 4, pushed: 2, emailed: 1, texted: 0, failed: 0 });
    expect(sendNotification.mock.calls.map((c) => JSON.parse(c[1]).tag).sort()).toEqual(["n2", "n3"]);
    expect(fetchMock.mock.calls.map((c) => JSON.parse(c[1].body).to[0])).toEqual(["a@example.com"]);
    // In-app-only rows are still marked so they aren't picked up again.
    for (const id of ["n1", "n2", "n3", "n4"]) {
      expect(row(id).delivered_at).toBe(NOW.toISOString());
      expect(row(id).delivery_error).toBeNull();
    }
  });

  it("skips channels whose keys are missing", async () => {
    vi.stubEnv("VAPID_PRIVATE_KEY", "");
    vi.stubEnv("RESEND_API_KEY", "");
    db.notifications = [notification("n1", "u-cust")];
    db.push_subscriptions = [sub("s1", "u-cust")];
    expect(await (await post()).json()).toEqual({ processed: 1, pushed: 0, emailed: 0, texted: 0, failed: 0 });
    expect(sendNotification).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getUserById).not.toHaveBeenCalled();
    expect(row("n1").delivered_at).toBe(NOW.toISOString());
  });

  it("never emails a @clearsweep.demo address, but still pushes", async () => {
    db.notifications = [notification("n1", "u-demo")];
    db.push_subscriptions = [sub("s1", "u-demo")];
    expect(await (await post()).json()).toEqual({ processed: 1, pushed: 1, emailed: 0, texted: 0, failed: 0 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(row("n1").delivered_at).toBe(NOW.toISOString());
    expect(row("n1").delivery_error).toBeNull();
  });

  it("removes push subscriptions that answer 404 or 410", async () => {
    db.notifications = [notification("n1", "u-cust", { channels: ["inapp", "push"], created_at: ago(3) }), notification("n2", "u-cust", { channels: ["inapp", "push"] })];
    db.push_subscriptions = [sub("gone", "u-cust"), sub("missing", "u-cust"), sub("live", "u-cust"), sub("other", "u-crew")];
    sendNotification.mockImplementation(async (s: { endpoint: string }) => {
      if (s.endpoint.includes("gone")) throw Object.assign(new Error("Received unexpected response code"), { statusCode: 410, body: "gone", endpoint: s.endpoint });
      if (s.endpoint.includes("missing")) throw Object.assign(new Error("Received unexpected response code"), { statusCode: 404, endpoint: s.endpoint });
      return { statusCode: 201 };
    });
    expect(await (await post()).json()).toEqual({ processed: 2, pushed: 2, emailed: 0, texted: 0, failed: 0 });
    expect(db.push_subscriptions.map((s) => s.id).sort()).toEqual(["live", "other"]);
    expect(logged()).not.toContain("endpoint-token");
  });

  it("records an expired-only push as done (nothing left to retry)", async () => {
    db.notifications = [notification("n1", "u-cust", { channels: ["inapp", "push"] })];
    db.push_subscriptions = [sub("gone", "u-cust")];
    sendNotification.mockRejectedValue(Object.assign(new Error("gone"), { statusCode: 410 }));
    expect(await (await post()).json()).toEqual({ processed: 1, pushed: 0, emailed: 0, texted: 0, failed: 1 });
    expect(db.push_subscriptions).toEqual([]);
    expect(row("n1").delivered_at).toBe(NOW.toISOString());
    expect(row("n1").delivery_error).toBe("push: subscription expired");
  });

  it("keeps going when one notification fails, and leaves the failure for a retry", async () => {
    db.notifications = [
      notification("n1", "u-cust", { created_at: ago(9) }),
      notification("n2", "u-crew", { created_at: ago(8) }),
      notification("n3", "u-owner", { created_at: ago(7) }),
      notification("n4", "u-ghost", { created_at: ago(6) }),
    ];
    db.push_subscriptions = [sub("s1", "u-cust"), sub("s2", "u-crew"), sub("s3", "u-owner")];
    sendNotification.mockImplementation(async (s: { endpoint: string }) => {
      if (s.endpoint.includes("s2")) throw Object.assign(new Error("push service exploded"), { statusCode: 500, body: `secret body ${VAPID_PRIVATE}` });
      if (s.endpoint.includes("s3")) throw new TypeError("socket hang up");
      return { statusCode: 201 };
    });
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => {
      const to = JSON.parse(init.body).to[0];
      if (to === "jordan@example.com") return Response.json({ name: "validation_error", message: `Invalid key ${RESEND_KEY}` }, { status: 422 });
      if (to === "pat@example.com") throw Object.assign(new Error("The operation timed out"), { name: "TimeoutError" });
      return Response.json({ id: "ok" });
    });
    const res = await post();
    expect(res.status).toBe(200);
    // n1: push ok, email timed out → delivered. n2: both failed → retry. n3: push failed, email ok → delivered.
    // n4: profile gone → nothing to send, marked so it never comes back.
    expect(await res.json()).toEqual({ processed: 4, pushed: 1, emailed: 1, texted: 0, failed: 1 });
    expect(row("n1").delivered_at).toBe(NOW.toISOString());
    expect(row("n1").delivery_error).toBeNull();
    expect(row("n2").delivered_at).toBeNull();
    expect(row("n2").delivery_error).toBe("push: 500; email: 422");
    expect(row("n3").delivered_at).toBe(NOW.toISOString());
    expect(row("n3").delivery_error).toBeNull();
    expect(row("n4").delivered_at).toBe(NOW.toISOString());
  });

  it("gives up on a notification that is still failing after two hours", async () => {
    db.notifications = [notification("old", "u-cust", { created_at: ago(121), delivery_error: "email: 500" }), notification("new", "u-cust", { created_at: ago(119) })];
    fetchMock.mockImplementation(async () => new Response("nope", { status: 500 }));
    expect(await (await post()).json()).toEqual({ processed: 2, pushed: 0, emailed: 0, texted: 0, failed: 2 });
    expect(row("old").delivered_at).toBe(NOW.toISOString());
    expect(row("old").delivery_error).toBe("email: 500");
    expect(row("new").delivered_at).toBeNull();
    expect(row("new").delivery_error).toBe("email: 500");
  });

  it("treats a failed recipient lookup as a retryable email failure", async () => {
    db.notifications = [notification("n1", "u-cust", { channels: ["inapp", "email"] })];
    getUserById.mockResolvedValue({ data: { user: null }, error: { message: "upstream" } });
    expect(await (await post()).json()).toEqual({ processed: 1, pushed: 0, emailed: 0, texted: 0, failed: 1 });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(row("n1").delivered_at).toBeNull();
    expect(row("n1").delivery_error).toBe("email: lookup failed");
  });

  it("looks each recipient's address up once per run", async () => {
    db.notifications = [notification("n1", "u-cust"), notification("n2", "u-cust"), notification("n3", "u-cust")];
    expect(await (await post()).json()).toEqual({ processed: 3, pushed: 0, emailed: 3, texted: 0, failed: 0 });
    expect(getUserById).toHaveBeenCalledTimes(1);
  });

  it("returns zeros when there is nothing to do", async () => {
    db.notifications = [
      notification("done", "u-cust", { delivered_at: ago(1) }),
      notification("stale", "u-cust", { created_at: ago(25 * 60) }),
    ];
    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ processed: 0, pushed: 0, emailed: 0, texted: 0, failed: 0 });
    expect(sendNotification).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(row("stale").delivered_at).toBeNull();
  });

  it("takes at most 50, oldest first, never more than a few at a time", async () => {
    db.notifications = Array.from({ length: 60 }, (_, i) => notification(`n${String(i).padStart(2, "0")}`, "u-cust", { channels: ["inapp", "push"], created_at: ago(100 - i) }));
    db.push_subscriptions = [sub("s1", "u-cust")];
    let running = 0;
    let peak = 0;
    sendNotification.mockImplementation(async () => {
      peak = Math.max(peak, ++running);
      await new Promise((r) => setTimeout(r, 1));
      running--;
      return { statusCode: 201 };
    });
    expect(await (await post()).json()).toEqual({ processed: 50, pushed: 50, emailed: 0, texted: 0, failed: 0 });
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(5);
    expect(db.notifications.filter((n) => n.delivered_at).map((n) => n.id)).toEqual(db.notifications.slice(0, 50).map((n) => n.id));
  });

  it("doesn't send what another run has already claimed", async () => {
    db.notifications = [notification("n1", "u-cust"), notification("n2", "u-cust")];
    db.push_subscriptions = [sub("s1", "u-cust")];
    // A second dispatcher finishes n2 between this run's read and its claim.
    getUserById.mockImplementation(async (id: string) => {
      row("n2").delivered_at = ago(0);
      return { data: { user: { id, email: db.emails[id] } }, error: null };
    });
    const [a, b] = await Promise.all([post(), post()]);
    const totals = [await a.json(), await b.json()];
    expect(totals[0].processed + totals[1].processed).toBeLessThanOrEqual(2);
    expect(sendNotification.mock.calls.filter((c) => JSON.parse(c[1]).tag === "n1")).toHaveLength(1);
    expect(fetchMock.mock.calls.filter((c) => c[1].headers["Idempotency-Key"].endsWith("-n1"))).toHaveLength(1);
  });

  it("answers 500 without details when the batch can't be loaded", async () => {
    db.notifications = [notification("n1", "u-cust")];
    db.fail.add("notifications:select");
    const res = await post();
    expect(res.status).toBe(500);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ error: "Notification delivery failed" });
    for (const s of ALL_SECRETS) expect(text + logged()).not.toContain(s);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("never sends to an endpoint that is not a known push service, and removes it", async () => {
    db.notifications = [notification("n1", "u-cust", { channels: ["inapp", "push"] })];
    db.push_subscriptions = [
      sub("ok", "u-cust"),
      { ...sub("ssrf", "u-cust"), endpoint: "https://169.254.169.254/latest/meta-data/endpoint-token" },
      { ...sub("local", "u-cust"), endpoint: "https://localhost:6379/endpoint-token" },
      { ...sub("userinfo", "u-cust"), endpoint: "https://fcm.googleapis.com@evil.example/endpoint-token" },
      { ...sub("plain", "u-crew"), endpoint: "http://fcm.googleapis.com/fcm/send/endpoint-token" },
    ];
    expect(await (await post()).json()).toEqual({ processed: 1, pushed: 1, emailed: 0, texted: 0, failed: 0 });
    expect(sendNotification).toHaveBeenCalledTimes(1);
    expect(sendNotification.mock.calls[0][0].endpoint).toBe("https://fcm.googleapis.com/fcm/send/ok-endpoint-token");
    // "plain" belongs to somebody with nothing waiting: only this batch's recipients are loaded.
    expect(db.push_subscriptions.map((s) => s.id).sort()).toEqual(["ok", "plain"]);
    for (const s of ["169.254", "localhost", "evil.example", "endpoint-token"]) expect(logged()).not.toContain(s);
  });

  it("sends one person's devices at the same time", async () => {
    db.notifications = [notification("n1", "u-cust", { channels: ["inapp", "push"] })];
    db.push_subscriptions = [sub("s1", "u-cust"), sub("s2", "u-cust"), sub("s3", "u-cust")];
    const release: (() => void)[] = [];
    sendNotification.mockImplementation(() => new Promise((resolve) => release.push(() => resolve({ statusCode: 201 }))));
    const res = post();
    await vi.waitFor(() => expect(sendNotification).toHaveBeenCalledTimes(3)); // all three in flight before any answers
    release.forEach((r) => r());
    expect(await (await res).json()).toEqual({ processed: 1, pushed: 1, emailed: 0, texted: 0, failed: 0 });
  });

  it("stops at the time budget: rows not reached stay unclaimed, a row in flight is released", async () => {
    const { runDispatch } = await import("@/lib/notify/dispatch");
    const config = { appUrl: "https://app.brightclean.example", vapid: { publicKey: "p", privateKey: VAPID_PRIVATE, subject: "mailto:x@example.com" }, email: null };
    const client = { from, auth: { admin: { getUserById } } } as never;
    db.notifications = Array.from({ length: 12 }, (_, i) => notification(`n${String(i).padStart(2, "0")}`, "u-cust", { channels: ["inapp", "push"], created_at: ago(30 - i) }));
    db.push_subscriptions = [sub("s1", "u-cust")];
    // Each send takes 20 s of (fake) clock: the first four rows start, then the 45 s budget is spent.
    let sends = 0;
    sendNotification.mockImplementation(async () => {
      sends++;
      vi.setSystemTime(new Date(Date.now() + 20_000));
      return { statusCode: 201 };
    });
    expect(await runDispatch(client, config, NOW)).toEqual({ processed: sends, pushed: sends, emailed: 0, texted: 0, failed: 0 });
    expect(sends).toBeGreaterThan(0);
    expect(sends).toBeLessThan(12);
    const delivered = db.notifications.filter((n) => n.delivered_at !== null);
    expect(delivered.length).toBe(sends); // nothing is marked delivered without having been sent
    expect(db.notifications.filter((n) => n.delivered_at === null).every((n) => n.delivery_error === null)).toBe(true);

    // A send that never answers: the row is given back for the next run, with a reason.
    vi.setSystemTime(NOW);
    db.notifications = [notification("slow", "u-cust", { channels: ["inapp", "push"] }), notification("later", "u-cust", { channels: ["inapp", "push"] })];
    sendNotification.mockReset().mockImplementation(() => new Promise(() => {}));
    expect(await runDispatch(client, config, NOW, { budgetMs: 40 })).toEqual({ processed: 2, pushed: 0, emailed: 0, texted: 0, failed: 2 });
    expect(sendNotification).toHaveBeenCalledTimes(2);
    for (const id of ["slow", "later"]) {
      expect(row(id).delivered_at).toBeNull();
      expect(row(id).delivery_error).toBe("push: out of time");
    }
  });

  it("does not retry what the provider refused for good (4xx other than 408 / 429)", async () => {
    db.notifications = ["n400", "n401", "n403", "n422", "n408", "n429", "n500"].map((id) => notification(id, "u-cust", { channels: ["inapp", "email"], title: id }));
    fetchMock.mockImplementation(async (_url: string, init: { body: string }) => new Response("no", { status: Number(JSON.parse(init.body).subject.replace(/\D/g, "")) }));
    expect(await (await post()).json()).toEqual({ processed: 7, pushed: 0, emailed: 0, texted: 0, failed: 7 });
    for (const id of ["n400", "n401", "n403", "n422"]) {
      expect(row(id).delivered_at, id).toBe(NOW.toISOString());
      expect(row(id).delivery_error, id).toBe(`email: ${id.slice(1)}`);
    }
    for (const id of ["n408", "n429", "n500"]) {
      expect(row(id).delivered_at, id).toBeNull();
      expect(row(id).delivery_error, id).toBe(`email: ${id.slice(1)}`);
    }
    // Push: a refused request is final too, but the subscription is kept (only 404 / 410 mean it is gone).
    db.notifications = [notification("p403", "u-crew", { channels: ["inapp", "push"] }), notification("p429", "u-owner", { channels: ["inapp", "push"] })];
    db.push_subscriptions = [sub("s2", "u-crew"), sub("s3", "u-owner")];
    sendNotification.mockImplementation(async (s: { endpoint: string }) => {
      throw Object.assign(new Error("refused"), { statusCode: s.endpoint.includes("s2") ? 403 : 429 });
    });
    await post();
    expect(row("p403").delivered_at).toBe(NOW.toISOString());
    expect(row("p403").delivery_error).toBe("push: 403");
    expect(row("p429").delivered_at).toBeNull();
    expect(db.push_subscriptions.length).toBe(2);
  });

  it("never puts secrets, addresses, endpoints or message text in the response or the logs", async () => {
    db.notifications = [notification("n1", "u-cust"), notification("n2", "u-crew"), notification("n3", "u-owner")];
    db.push_subscriptions = [sub("s1", "u-cust"), sub("s2", "u-crew"), sub("s3", "u-owner")];
    sendNotification.mockImplementation(async (s: { endpoint: string }) => {
      throw Object.assign(new Error(`failed for ${s.endpoint} with ${VAPID_PRIVATE}`), { statusCode: s.endpoint.includes("s1") ? 410 : 403, body: VAPID_PRIVATE, endpoint: s.endpoint });
    });
    fetchMock.mockImplementation(async () => Response.json({ message: `API key ${RESEND_KEY} is invalid for pat@example.com` }, { status: 401 }));
    db.fail.add("push_subscriptions:delete");
    const res = await post();
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ processed: 3, pushed: 0, emailed: 0, texted: 0, failed: 3 });
    const everything = text + logged() + JSON.stringify(db.notifications.map((n) => n.delivery_error));
    expect(vi.mocked(console.error).mock.calls.length).toBeGreaterThan(0);
    for (const s of [...ALL_SECRETS, "pat@example.com", "jordan@example.com", "boss@example.com", "endpoint-token", "googleapis", "evil.example", "Private body", "Title n", "p256-", "auth-s", "is invalid"])
      expect(everything).not.toContain(s);
    expect(row("n2").delivery_error).toBe("push: 403; email: 401");
  });
});

describe("text messages (0.8)", () => {
  const SID = "AC" + "0".repeat(31) + "1";
  const TOKEN = "twilio-token-DUMMY-5";
  const texts = () => fetchMock.mock.calls.filter(([url]) => String(url).startsWith("https://api.twilio.com/"));
  const smsProfile = (over: Row = {}) => profile("u-cust", "customer", { sms_phone: "+17345550188", sms_consent_at: ago(60), sms_opted_out_at: null, ...over });
  const onTheWay = (id: string) => notification(id, "u-cust", { kind: "on_the_way", title: "Your cleaner is on the way", body: "Remy is heading to you now.", channels: ["inapp", "push", "email", "sms"] });

  beforeEach(() => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", SID);
    vi.stubEnv("TWILIO_AUTH_TOKEN", TOKEN);
    vi.stubEnv("TWILIO_FROM_NUMBER", "+17345550100");
    fetchMock.mockImplementation(async (url: string) =>
      String(url).startsWith("https://api.twilio.com/") ? Response.json({ sid: "SM1" }, { status: 201 }) : Response.json({ id: "email-id" }),
    );
  });

  it("texts a customer who opted in, with the brand and the STOP line", async () => {
    db.profiles = [smsProfile()];
    db.notifications = [onTheWay("n1")];
    expect(await (await post()).json()).toEqual({ processed: 1, pushed: 0, emailed: 1, texted: 1, failed: 0 });
    const [[url, init]] = texts();
    expect(url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${SID}/Messages.json`);
    const form = new URLSearchParams(String(init.body));
    expect(form.get("To")).toBe("+17345550188");
    expect(form.get("From")).toBe("+17345550100");
    expect(form.get("Body")).toBe("ClearSweep: Your cleaner is on the way. Remy is heading to you now. Reply STOP to opt out.");
    expect(logged()).not.toContain(TOKEN);
  });

  it("sends no text without opt-in, after STOP, for other kinds, or with no Twilio keys", async () => {
    db.profiles = [smsProfile({ sms_consent_at: null })];
    db.notifications = [onTheWay("n1")];
    await post();
    db.profiles = [smsProfile({ sms_opted_out_at: ago(5) })];
    db.notifications = [onTheWay("n2")];
    await post();
    db.profiles = [smsProfile()];
    db.notifications = [notification("n3", "u-cust")];
    await post();
    expect(texts()).toHaveLength(0);
    vi.stubEnv("TWILIO_AUTH_TOKEN", "");
    db.notifications = [onTheWay("n4")];
    expect(await (await post()).json()).toEqual({ processed: 1, pushed: 0, emailed: 1, texted: 0, failed: 0 });
    expect(texts()).toHaveLength(0);
  });

  it("records a STOP that Twilio reports, and does not retry it", async () => {
    db.profiles = [smsProfile({ notify_email: false })];
    db.notifications = [onTheWay("n1")];
    fetchMock.mockImplementation(async () => Response.json({ code: 21610, message: "unsubscribed" }, { status: 400 }));
    expect(await (await post()).json()).toEqual({ processed: 1, pushed: 0, emailed: 0, texted: 0, failed: 1 });
    expect(db.profiles[0].sms_opted_out_at).toBeTruthy();
    expect(row("n1").delivered_at).not.toBeNull();
    expect(row("n1").delivery_error).toBe("sms: 400-21610");
  });

  it("does not retry a text whose answer never came (it may have been sent)", async () => {
    db.profiles = [smsProfile({ notify_email: false })];
    db.notifications = [onTheWay("n1")];
    fetchMock.mockImplementation(async () => {
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    });
    await post();
    expect(row("n1").delivered_at).not.toBeNull();
    fetchMock.mockImplementation(async () => new Response("busy", { status: 503 }));
    db.notifications = [onTheWay("n2")];
    await post();
    expect(row("n2").delivered_at).toBeNull();
    expect(row("n2").delivery_error).toBe("sms: 503");
  });

  it("does not read the text columns when Twilio is not configured", async () => {
    vi.stubEnv("TWILIO_ACCOUNT_SID", "");
    const select = vi.fn();
    createClient.mockImplementation(() => ({
      from: (t: "notifications" | "profiles" | "push_subscriptions") => {
        const q = from(t);
        const original = q.select;
        q.select = ((cols?: string) => (t === "profiles" && select(cols), original())) as typeof q.select;
        return q;
      },
      auth: { admin: { getUserById } },
    }));
    db.notifications = [onTheWay("n1")];
    await post();
    expect(select).toHaveBeenCalledWith("id,role,notify_push,notify_email");
  });
});
