import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getUser = vi.fn();
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ auth: { getUser } }) }));

const KEY = "geo-secret-key";
const fetchMock = vi.fn();

async function load(mode: "demo" | "live" = "demo") {
  vi.resetModules();
  vi.stubEnv("NEXT_PUBLIC_APP_MODE", mode);
  return (await import("./route")).GET;
}
const call = (GET: (r: Request) => Promise<Response>, q: string | null, token: string | null = "good") =>
  GET(
    new Request(`http://localhost/api/geocode${q === null ? "" : `?q=${encodeURIComponent(q)}`}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    }),
  );

beforeEach(() => {
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "https://example.supabase.co");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "anon");
  vi.stubEnv("GEOAPIFY_API_KEY", KEY);
  getUser.mockReset();
  getUser.mockImplementation(async (token: string) =>
    token.startsWith("good") ? { data: { user: { id: `user-${token}` } }, error: null } : { data: { user: null }, error: new Error("bad jwt") },
  );
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("GET /api/geocode", () => {
  it("refuses requests without a valid session and never calls the provider", async () => {
    const GET = await load();
    expect((await call(GET, "410 E Cross St", null)).status).toBe(401);
    expect((await call(GET, "410 E Cross St", "forged")).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("validates the query length", async () => {
    const GET = await load();
    for (const q of [null, "ab", "   a  ", "x".repeat(201)]) expect((await call(GET, q)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns mapped suggestions, uncached, without leaking the key", async () => {
    fetchMock.mockResolvedValue(
      Response.json({ results: [{ formatted: "410 East Cross Street, Ypsilanti, MI 48198, United States of America", lat: 42.2459, lon: -83.6087, result_type: "building", rank: { confidence: 1 } }] }),
    );
    const GET = await load("live");
    const res = await call(GET, "  410 E Cross ");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({ results: [{ label: "410 East Cross Street, Ypsilanti, MI 48198", lat: 42.2459, lng: -83.6087 }] });
    expect(text).not.toContain(KEY);
    const url = new URL(fetchMock.mock.calls[0][0] as string);
    expect(url.hostname).toBe("api.geoapify.com");
    expect(url.searchParams.get("text")).toBe("410 E Cross");
    expect(url.searchParams.get("apiKey")).toBe(KEY);
  });

  it("signs each suggestion when the signing secret is set, and never the demo fallback", async () => {
    vi.stubEnv("GEOCODE_SIGNING_SECRET", "signing-secret-1");
    fetchMock.mockResolvedValue(
      Response.json({ results: [{ formatted: "410 East Cross Street, Ypsilanti, MI 48198", lat: 42.245912345, lon: -83.608712345, result_type: "building", rank: { confidence: 1 } }] }),
    );
    const { verifyLocation } = await import("@/lib/geocode/token");
    const live = await (await call(await load("live"), "410 E Cross")).text();
    expect(live).not.toContain("signing-secret-1");
    const [result] = (JSON.parse(live) as { results: { label: string; token: string }[] }).results;
    expect(verifyLocation(result.token, "signing-secret-1")).toEqual({ label: result.label, lat: 42.24591, lng: -83.60871 });

    vi.stubEnv("GEOAPIFY_API_KEY", "");
    const demo = await (await call(await load("demo"), "215 N Huron St, Ypsilanti, MI")).json();
    expect(demo.results[0]).not.toHaveProperty("token");
  });

  it("sends the provider key trimmed", async () => {
    vi.stubEnv("GEOAPIFY_API_KEY", ` ${KEY}\n`);
    fetchMock.mockResolvedValue(Response.json({ results: [] }));
    await call(await load("live"), "410 E Cross St");
    expect(new URL(fetchMock.mock.calls[0][0] as string).searchParams.get("apiKey")).toBe(KEY);
  });

  it("hides provider errors and logs neither the key nor the address", async () => {
    fetchMock.mockResolvedValue(Response.json({ statusCode: 401, error: "Unauthorized", message: `Invalid apiKey ${KEY}` }, { status: 401 }));
    const GET = await load("live");
    const res = await call(GET, "77 Secret Lane");
    expect(res.status).toBe(502);
    const text = await res.text();
    expect(text).not.toContain(KEY);
    expect(text).not.toContain("Invalid apiKey");
    const logged = JSON.stringify(vi.mocked(console.error).mock.calls);
    expect(logged).not.toContain(KEY);
    expect(logged).not.toContain("Secret Lane");
  });

  it("reports a timeout without details", async () => {
    fetchMock.mockRejectedValue(Object.assign(new Error(`aborted https://api.geoapify.com/?apiKey=${KEY}`), { name: "TimeoutError" }));
    const GET = await load("live");
    const res = await call(GET, "410 E Cross St");
    expect(res.status).toBe(504);
    expect(await res.text()).not.toContain(KEY);
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).not.toContain(KEY);
  });

  it("falls back to the demo geocoder in demo mode without a key", async () => {
    vi.stubEnv("GEOAPIFY_API_KEY", "");
    const GET = await load("demo");
    const res = await call(GET, "215 N Huron St, Ypsilanti, MI");
    expect(await res.json()).toEqual({ results: [{ label: "215 N Huron St, Ypsilanti, MI", lat: 42.2437, lng: -83.6143 }] });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("answers 503 in live mode without a key", async () => {
    vi.stubEnv("GEOAPIFY_API_KEY", "");
    const GET = await load("live");
    const res = await call(GET, "215 N Huron St");
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "Address lookup is not configured" });
  });

  it("limits each user to 20 lookups a minute", async () => {
    fetchMock.mockImplementation(async () => Response.json({ results: [] }));
    const GET = await load("live");
    for (let i = 0; i < 20; i++) expect((await call(GET, "410 E Cross St", "good-a")).status).toBe(200);
    const blocked = await call(GET, "410 E Cross St", "good-a");
    expect(blocked.status).toBe(429);
    expect(Number(blocked.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await call(GET, "410 E Cross St", "good-b")).status).toBe(200);
    // One auth check per token, not per keystroke.
    expect(getUser).toHaveBeenCalledTimes(2);
  });
});
