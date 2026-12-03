import { describe, expect, it, vi } from "vitest";
import { RateLimiter } from "@/lib/geocode/rateLimit";
import { INVITE_LIMIT_PER_MINUTE, appOrigin, inviteEmailStatus, sendInviteEmail, type InviteDb, type InviteSendDeps } from "@/lib/server/inviteSend";

const OWNER = "0b1d6d3e-58a8-4a52-9d0f-6f0a3c1f7e11";
const INVITE = "9a7c1f44-2a53-4a0e-8b0e-5a4c7b2d1e90";
const TOKEN = "3f0c2a52-7b1e-4c6d-9a53-0d6f4f1f2a10";
const ENV = {
  NEXT_PUBLIC_SUPABASE_URL: "https://db.example.co",
  SUPABASE_SERVICE_ROLE_KEY: "service-key-secret",
  APP_URL: "https://clearsweep.example",
  RESEND_API_KEY: "re_secret",
  EMAIL_FROM: "ClearSweep <crew@clearsweep.example>",
};

function setup(over: Partial<InviteSendDeps> = {}, dbOver: Partial<InviteDb> = {}) {
  const db: InviteDb = {
    inviteForEmail: vi.fn().mockResolvedValue({
      data: { invite_id: INVITE, email: "cleaner@example.com", full_name: "Casey Tester", token: TOKEN, expires_at: "2026-12-17T12:00:00Z" },
      error: null,
    }),
    markEmailed: vi.fn().mockResolvedValue({ error: null }),
    ...dbOver,
  };
  const deps: InviteSendDeps = {
    live: true,
    env: ENV,
    verify: vi.fn().mockResolvedValue(OWNER),
    db: vi.fn(() => db),
    send: vi.fn().mockResolvedValue({ sent: true, via: "resend" }),
    limiter: new RateLimiter(INVITE_LIMIT_PER_MINUTE, 60_000),
    log: vi.fn(),
    ...over,
  };
  return { deps, db };
}

const post = (body: unknown = { invite_id: INVITE }, headers: Record<string, string> = {}) =>
  new Request("https://attacker.example/api/invites/send", {
    method: "POST",
    headers: { Authorization: "Bearer session-token", "Content-Type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

describe("POST /api/invites/send", () => {
  it("emails the invite the database returns, to the database's address, with a link on APP_URL", async () => {
    const { deps, db } = setup();
    const res = await sendInviteEmail(post({ invite_id: INVITE, link: "https://evil.example/invite/x", to: "victim@example.com" }), deps);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ sent: true });
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(deps.verify).toHaveBeenCalledWith("session-token");
    expect(deps.db).toHaveBeenCalledWith("https://db.example.co", "service-key-secret");
    expect(db.inviteForEmail).toHaveBeenCalledWith(OWNER, INVITE);
    const [message] = vi.mocked(deps.send).mock.calls[0];
    expect(message.to).toBe("cleaner@example.com");
    expect(message.html).toContain(`href="https://clearsweep.example/invite/${TOKEN}"`);
    expect(message.text).toContain(`Join the crew: https://clearsweep.example/invite/${TOKEN}`);
    // Nothing from the request body or its host reaches the message.
    expect(message.html + message.text).not.toMatch(/evil\.example|attacker\.example|victim@example\.com/);
    expect(db.markEmailed).toHaveBeenCalledWith(INVITE);
    expect(deps.log).not.toHaveBeenCalled();
  });

  it("refuses a missing, malformed or rejected session before touching the database", async () => {
    for (const headers of [{ Authorization: "" }, { Authorization: "Basic abc" }]) {
      const { deps } = setup();
      const res = await sendInviteEmail(post(undefined, headers), deps);
      expect(res.status).toBe(401);
      expect(deps.verify).not.toHaveBeenCalled();
      expect(deps.db).not.toHaveBeenCalled();
    }
    const rejected = setup({ verify: vi.fn().mockResolvedValue(null) });
    expect((await sendInviteEmail(post(), rejected.deps)).status).toBe(401);
    expect(rejected.deps.db).not.toHaveBeenCalled();
    const down = setup({ verify: vi.fn().mockRejectedValue(new Error("auth down")) });
    expect((await sendInviteEmail(post(), down.deps)).status).toBe(503);
    const unset = setup({ verify: vi.fn().mockResolvedValue("unconfigured") });
    expect((await sendInviteEmail(post(), unset.deps)).status).toBe(503);
    expect(unset.deps.send).not.toHaveBeenCalled();
  });

  it("refuses anyone who is not the owner", async () => {
    const { deps, db } = setup({}, { inviteForEmail: vi.fn().mockResolvedValue({ data: null, error: { code: "P0001", message: "Owners only" } }) });
    const res = await sendInviteEmail(post(), deps);
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: "Only the owner can send invites." });
    expect(deps.send).not.toHaveBeenCalled();
    expect(db.markEmailed).not.toHaveBeenCalled();
  });

  it("refuses bodies that are not {invite_id: uuid}", async () => {
    const cases: [unknown, Record<string, string>, number][] = [
      [{}, {}, 400],
      [{ invite_id: "nope" }, {}, 400],
      [{ invite_id: 7 }, {}, 400],
      [{ invite_id: `${INVITE}' or 1=1` }, {}, 400],
      ["[1]", {}, 400],
      ["{not json", {}, 400],
      [{ invite_id: INVITE }, { "Content-Type": "text/plain" }, 415],
      [JSON.stringify({ invite_id: INVITE, pad: "x".repeat(210 * 1024) }), {}, 413],
    ];
    for (const [body, headers, status] of cases) {
      const { deps } = setup();
      const res = await sendInviteEmail(post(body, headers), deps);
      expect(res.status, JSON.stringify(body).slice(0, 40)).toBe(status);
      expect(deps.db).not.toHaveBeenCalled();
      expect(deps.send).not.toHaveBeenCalled();
    }
  });

  it("rate-limits each owner on this server, separately from other owners", async () => {
    const { deps } = setup();
    for (let i = 0; i < INVITE_LIMIT_PER_MINUTE; i++) expect((await sendInviteEmail(post(), deps)).status).toBe(200);
    const res = await sendInviteEmail(post(), deps);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(deps.send).toHaveBeenCalledTimes(INVITE_LIMIT_PER_MINUTE);
    vi.mocked(deps.verify).mockResolvedValue("another-owner");
    expect((await sendInviteEmail(post(), deps)).status).toBe(200);
  });

  it("passes on the database's own refusals: hourly limit, unusable invite", async () => {
    const limit = setup({}, { inviteForEmail: vi.fn().mockResolvedValue({ data: null, error: { code: "CS011", message: "Too many invite emails. Try again in an hour." } }) });
    const res = await sendInviteEmail(post(), limit.deps);
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "Too many invite emails. Try again in an hour." });
    const gone = setup({}, { inviteForEmail: vi.fn().mockResolvedValue({ data: null, error: { code: "P0001", message: "Invite not found" } }) });
    const res2 = await sendInviteEmail(post(), gone.deps);
    expect(res2.status).toBe(404);
    expect(await res2.json()).toEqual({ error: "Invite not found" });
    expect(gone.deps.send).not.toHaveBeenCalled();
  });

  it("never forwards a raw database error, and logs only the step", async () => {
    const { deps } = setup({}, { inviteForEmail: vi.fn().mockResolvedValue({ data: null, error: { code: "42501", message: "permission denied for function invite_for_email (service-key-secret)" } }) });
    const res = await sendInviteEmail(post(), deps);
    expect(res.status).toBe(502);
    expect(JSON.stringify(await res.json())).not.toMatch(/permission|secret/);
    expect(vi.mocked(deps.log).mock.calls).toEqual([["invites: lookup failed"]]);
    const thrown = setup({}, { inviteForEmail: vi.fn().mockRejectedValue(new Error("fetch failed")) });
    expect((await sendInviteEmail(post(), thrown.deps)).status).toBe(502);
  });

  it("the public demo never sends", async () => {
    const { deps } = setup({ live: false });
    const res = await sendInviteEmail(post(), deps);
    expect(await res.json()).toEqual({ sent: false, reason: "demo" });
    expect(deps.db).not.toHaveBeenCalled();
    expect(deps.send).not.toHaveBeenCalled();
  });

  it("says so, and sends nothing, when mail, the service key or the app address is not set up", async () => {
    for (const env of [
      { ...ENV, RESEND_API_KEY: "" },
      { ...ENV, SUPABASE_SERVICE_ROLE_KEY: "" },
      { ...ENV, APP_URL: "" }, // live: the request's own host is never used for the link
      { ...ENV, APP_URL: "https://clearsweep.example/some/path" },
    ]) {
      const { deps, db } = setup({ env });
      const res = await sendInviteEmail(post(), deps);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ sent: false, reason: "not_configured" });
      expect(deps.send).not.toHaveBeenCalled();
      expect(db.markEmailed).not.toHaveBeenCalled();
    }
  });

  it("hides itself on a database without the invite functions", async () => {
    const { deps } = setup({}, { inviteForEmail: vi.fn().mockResolvedValue({ data: null, error: { code: "PGRST202", message: "Could not find the function public.invite_for_email" } }) });
    expect(await (await sendInviteEmail(post(), deps)).json()).toEqual({ sent: false, reason: "not_set_up" });
    expect(deps.send).not.toHaveBeenCalled();
  });

  it("a provider failure is reported without detail and not recorded as sent", async () => {
    const { deps, db } = setup({ send: vi.fn().mockResolvedValue({ sent: false, reason: "smtp_eauth" }) });
    expect(await (await sendInviteEmail(post(), deps)).json()).toEqual({ sent: false, reason: "send_failed" });
    expect(db.markEmailed).not.toHaveBeenCalled();
    expect(vi.mocked(deps.log).mock.calls).toEqual([["invites: send failed (smtp_eauth)"]]);
  });

  it("a sent email stays sent when recording it fails", async () => {
    const { deps } = setup({}, { markEmailed: vi.fn().mockResolvedValue({ error: { message: "boom" } }) });
    expect(await (await sendInviteEmail(post(), deps)).json()).toEqual({ sent: true });
    expect(vi.mocked(deps.log).mock.calls).toEqual([["invites: sent, but could not be recorded"]]);
  });

  it("never logs the address, the link, the token, the body or a key", async () => {
    const lines: string[] = [];
    const log = (l: string) => void lines.push(l);
    await sendInviteEmail(post(), setup({ log, send: vi.fn().mockResolvedValue({ sent: false, reason: "resend_500" }) }).deps);
    await sendInviteEmail(post(), setup({ log }, { markEmailed: vi.fn().mockRejectedValue(new Error("x")) }).deps);
    await sendInviteEmail(post(), setup({ log }, { inviteForEmail: vi.fn().mockRejectedValue(new Error(`cleaner@example.com ${TOKEN}`)) }).deps);
    expect(lines).toHaveLength(3);
    expect(lines.join("\n")).not.toMatch(new RegExp(`example\\.com|${TOKEN}|${INVITE}|secret|invite/|Join`));
  });
});

describe("appOrigin", () => {
  const req = new Request("https://attacker.example/api/invites/send");
  it("uses APP_URL, then the host's own production domain; a live server never trusts the request", () => {
    expect(appOrigin(ENV, true, req)).toBe("https://clearsweep.example");
    expect(appOrigin({ VERCEL_PROJECT_PRODUCTION_URL: "clearsweep-live.vercel.app" }, true, req)).toBe("https://clearsweep-live.vercel.app");
    expect(appOrigin({}, true, req)).toBeNull();
    expect(appOrigin({}, false, new Request("http://localhost:3000/api/invites/send"))).toBe("http://localhost:3000");
  });
});

describe("GET /api/invites/send", () => {
  const get = (auth = "Bearer session-token") => new Request("https://clearsweep.example/api/invites/send", { headers: { Authorization: auth } });
  it("tells a signed-in user whether invites are emailed here", async () => {
    expect(await (await inviteEmailStatus(get(), setup().deps)).json()).toEqual({ configured: true });
    expect(await (await inviteEmailStatus(get(), setup({ env: { ...ENV, RESEND_API_KEY: "" } }).deps)).json()).toEqual({ configured: false });
    expect(await (await inviteEmailStatus(get(), setup({ live: false }).deps)).json()).toEqual({ configured: false });
    expect((await inviteEmailStatus(get(""), setup().deps)).status).toBe(401);
  });
});
