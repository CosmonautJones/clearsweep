import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { serverEnv } from "./env";

const getUser = vi.fn();
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ auth: { getUser } }) }));

const jwt = (exp: number, tail = "sig") => `h.${Buffer.from(JSON.stringify({ sub: "u1", exp })).toString("base64url")}.${tail}`;
const T0 = Date.parse("2026-12-01T12:00:00Z");

async function load() {
  vi.resetModules();
  return import("./auth");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(T0);
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
  getUser.mockReset();
  getUser.mockResolvedValue({ data: { user: { id: "u1" } }, error: null });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("userIdFor", () => {
  it("asks Supabase once per token per 60 s, and a revoked session stops working when that minute is up", async () => {
    const { userIdFor, TOKEN_TTL_MS } = await load();
    const token = jwt(T0 / 1000 + 3600);
    expect(await userIdFor(token)).toBe("u1");
    vi.advanceTimersByTime(TOKEN_TTL_MS - 1);
    expect(await userIdFor(token)).toBe("u1");
    expect(getUser).toHaveBeenCalledTimes(1);
    // Signed out meanwhile. Using the token did not extend the cache: one more millisecond and it is asked again.
    getUser.mockResolvedValue({ data: { user: null }, error: new Error("session not found") });
    vi.advanceTimersByTime(1);
    expect(await userIdFor(token)).toBeNull();
    expect(await userIdFor(token)).toBeNull(); // a refusal is never cached as a success
    expect(getUser).toHaveBeenCalledTimes(3);
  });

  it("never remembers a token past its own expiry", async () => {
    const { userIdFor } = await load();
    const token = jwt(T0 / 1000 + 10);
    expect(await userIdFor(token)).toBe("u1");
    vi.advanceTimersByTime(9_999);
    await userIdFor(token);
    expect(getUser).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    getUser.mockResolvedValue({ data: { user: null }, error: new Error("expired") });
    expect(await userIdFor(token)).toBeNull();
  });

  it("keys the cache on the whole token: tokens that differ only at the end are different sessions", async () => {
    const { userIdFor } = await load();
    const exp = T0 / 1000 + 3600;
    const shared = "x".repeat(4000);
    expect(await userIdFor(jwt(exp, `${shared}A`))).toBe("u1");
    getUser.mockResolvedValue({ data: { user: null }, error: new Error("bad signature") });
    expect(await userIdFor(jwt(exp, `${shared}B`))).toBeNull();
    expect(await userIdFor(jwt(exp, shared))).toBeNull();
    expect(getUser).toHaveBeenCalledTimes(3);
  });

  it("reads the bearer token strictly", async () => {
    const { bearerToken } = await load();
    const req = (h?: string) => new Request("http://x", { headers: h ? { Authorization: h } : {} });
    expect(bearerToken(req("Bearer abc"))).toBe("abc");
    for (const h of [undefined, "abc", "Basic abc", "Bearer", "Bearer a b", `Bearer ${"x".repeat(9000)}`]) expect(bearerToken(req(h))).toBeNull();
  });
});

describe("serverEnv", () => {
  it("trims and treats blank as unset", () => {
    expect(serverEnv("K", { K: "  value\n" })).toBe("value");
    expect(serverEnv("K", { K: " \n" })).toBeNull();
    expect(serverEnv("K", {})).toBeNull();
  });
});

describe("fullUserIdFor (owner-only routes)", () => {
  const withClaims = (claims: Record<string, unknown>) =>
    `h.${Buffer.from(JSON.stringify({ sub: "u1", exp: T0 / 1000 + 3600, ...claims })).toString("base64url")}.sig`;
  const factors = (status: string) => ({ data: { user: { id: "u1", factors: [{ id: "f1", status }] } }, error: null });

  it("lets a session in when the account has no verified authenticator", async () => {
    const { fullUserIdFor } = await load();
    getUser.mockResolvedValue(factors("unverified"));
    expect(await fullUserIdFor(withClaims({ aal: "aal1" }))).toBe("u1");
  });

  it("treats a password-only session as signed out once two-step is on, and lets the coded session in", async () => {
    const { fullUserIdFor, userIdFor } = await load();
    getUser.mockResolvedValue(factors("verified"));
    const passwordOnly = withClaims({ aal: "aal1" });
    expect(await fullUserIdFor(passwordOnly)).toBeNull();
    expect(await userIdFor(passwordOnly)).toBe("u1"); // other routes are unchanged
    expect(await fullUserIdFor(withClaims({}))).toBeNull();
    expect(await fullUserIdFor(withClaims({ aal: "aal2" }))).toBe("u1");
  });
});
