import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@supabase/supabase-js", () => ({ createClient: vi.fn() }));

beforeEach(() => {
  // No database configured: the door answers "not switched on yet" instead of guessing prices.
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_URL", "");
  vi.stubEnv("NEXT_PUBLIC_SUPABASE_ANON_KEY", "");
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "");
  vi.stubEnv("APP_URL", "https://app.example.com");
});
afterEach(() => vi.unstubAllEnvs());

async function load() {
  vi.resetModules();
  return {
    mcp: await import("./route"),
    quote: await import("../assistant/v1/quote/route"),
    spec: await import("../assistant/v1/openapi.json/route"),
    llms: await import("../../llms.txt/route"),
  };
}

const post = (path: string, body: unknown, type = "application/json") =>
  new Request(`https://app.example.com${path}`, { method: "POST", headers: { "content-type": type, "x-real-ip": "192.0.2.7" }, body: typeof body === "string" ? body : JSON.stringify(body) });

describe("assistant door routes", () => {
  it("speaks MCP over POST and turns away GET", async () => {
    const { mcp } = await load();
    const init = await mcp.POST(post("/api/mcp", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26" } }));
    expect(init.status).toBe(200);
    expect(await init.json()).toMatchObject({ result: { protocolVersion: "2025-03-26" } });
    const note = await mcp.POST(post("/api/mcp", { jsonrpc: "2.0", method: "notifications/initialized" }));
    expect(note.status).toBe(202);
    expect((await mcp.POST(post("/api/mcp", "{not json"))).status).toBe(400);
    expect(mcp.GET().status).toBe(405);
  });

  it("says the door isn't switched on when the database isn't there", async () => {
    const { mcp, quote } = await load();
    const q = await quote.POST(post("/api/assistant/v1/quote", { service: "deep", home: { sqft: 1200, bedrooms: 2, bathrooms: 1 } }));
    expect(q.status).toBe(503);
    expect(q.headers.get("access-control-allow-origin")).toBe("*");
    const tool = await mcp.POST(post("/api/mcp", { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "get_services", arguments: {} } }));
    expect(await tool.json()).toMatchObject({ result: { isError: true } });
  });

  it("wants JSON bodies", async () => {
    const { quote } = await load();
    expect((await quote.POST(post("/api/assistant/v1/quote", "service=deep", "text/plain"))).status).toBe(415);
    expect((await quote.POST(post("/api/assistant/v1/quote", "[1]"))).status).toBe(400);
  });

  it("publishes an OpenAPI document and llms.txt pointing at this site", async () => {
    const { spec, llms } = await load();
    const doc = await spec.GET(new Request("https://app.example.com/api/assistant/v1/openapi.json")).json();
    expect(doc.openapi).toBe("3.1.0");
    expect(doc.servers).toEqual([{ url: "https://app.example.com" }]);
    expect(Object.keys(doc.paths)).toEqual([
      "/api/assistant/v1/services",
      "/api/assistant/v1/quote",
      "/api/assistant/v1/availability",
      "/api/assistant/v1/booking-requests",
    ]);
    const text = await llms.GET(new Request("https://app.example.com/llms.txt")).text();
    expect(text.startsWith("# ScrubSite")).toBe(true);
    expect(text).toContain("https://app.example.com/api/mcp");
    expect(text).toMatch(/can't book or pay/);
  });
});
