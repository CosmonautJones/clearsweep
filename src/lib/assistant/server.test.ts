import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@supabase/supabase-js", () => ({ createClient: vi.fn() }));

const req = (headers: Record<string, string> = {}) => new Request("https://app.example.com/api/assistant/v1/services", { headers });

async function load() {
  vi.resetModules();
  return import("./server");
}

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
});
afterEach(() => vi.unstubAllEnvs());

describe("assistant door limits", () => {
  it("keys callers by the platform's address headers, with one bucket for anything else", async () => {
    const { callerKey } = await load();
    expect(callerKey(req({ "x-real-ip": "203.0.113.9" }))).toBe("203.0.113.9");
    expect(callerKey(req({ "x-forwarded-for": "2001:DB8::1, 10.0.0.1" }))).toBe("2001:db8::1");
    expect(callerKey(req())).toBe("unknown");
    expect(callerKey(req({ "x-real-ip": "<script>" }))).toBe("unknown");
  });

  it("allows a burst of 30 a minute per caller, then asks to wait", async () => {
    const { checkLimits, LIMITS } = await load();
    const r = req({ "x-real-ip": "198.51.100.1" });
    for (let i = 0; i < LIMITS.perMinute; i++) expect(await checkLimits(r, "read", { take: null })).toBe(0);
    expect(await checkLimits(r, "read", { take: null })).toBeGreaterThan(0);
    expect(await checkLimits(req({ "x-real-ip": "198.51.100.2" }), "read", { take: null })).toBe(0);
  });

  it("counts daily limits in the database when it can, per caller and for booking links", async () => {
    const { checkLimits } = await load();
    const take = vi.fn(async (key: string) => (key.startsWith("assistant:links:") ? 3600 : 0));
    const r = req({ "x-real-ip": "198.51.100.3" });
    expect(await checkLimits(r, "read", { take })).toBe(0);
    expect(await checkLimits(r, "link", { take })).toBe(3600);
    expect(take.mock.calls.map((c) => c[0])).toEqual([
      "assistant:all",
      "assistant:ip:198.51.100.3",
      "assistant:all",
      "assistant:ip:198.51.100.3",
      "assistant:links:198.51.100.3",
    ]);
  });

  it("answers with CORS headers so browser-based assistants can call it", async () => {
    const { answer, preflight, tooMany } = await load();
    expect(preflight().headers.get("access-control-allow-origin")).toBe("*");
    const a = answer({ status: 200, body: { ok: true } });
    expect(a.headers.get("access-control-allow-origin")).toBe("*");
    expect(a.headers.get("cache-control")).toContain("no-store");
    const t = tooMany(12.2);
    expect(t.status).toBe(429);
    expect(t.headers.get("retry-after")).toBe("13");
  });
});
