import { describe, expect, it, vi } from "vitest";
import { handleMcp, PROTOCOL_VERSIONS, TOOLS } from "./mcp";
import type { DoorDeps } from "./door";

const rules = { max_days_ahead: 90, rush_hours: 24, deposit_pct: 0.5, rush_pct: 0.3, cancel_free_hours: 48, late_cancel_fee: 40, travel_free_miles: 10, travel_per_mile: 2.25, max_service_miles: 30 };
const deps: DoorDeps = {
  rpc: async (fn) => ({ data: fn === "assistant_rules" ? rules : { total: 500, deposit: 250, balance: 250, lines: [], rules }, error: null }),
  origin: "https://app.example.com",
  now: () => new Date("2026-12-14T13:00:00Z"),
};
const call = (method: string, params?: unknown, id: number | string = 1) => handleMcp({ jsonrpc: "2.0", id, method, params }, deps);

describe("MCP server", () => {
  it("agrees a protocol version", async () => {
    const r = await call("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    expect(r.body).toMatchObject({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "scrubsite" } } });
    const newer = await call("initialize", { protocolVersion: "2099-01-01" });
    expect((newer.body as { result: { protocolVersion: string } }).result.protocolVersion).toBe(PROTOCOL_VERSIONS[0]);
  });

  it("answers notifications and stray responses with nothing", async () => {
    expect(await handleMcp({ jsonrpc: "2.0", method: "notifications/initialized" }, deps)).toEqual({ status: 202, body: null });
    expect(await handleMcp({ jsonrpc: "2.0", id: 4, result: {} }, deps)).toEqual({ status: 202, body: null });
  });

  it("lists four tools, each with a closed input schema", async () => {
    const r = await call("tools/list");
    const tools = (r.body as { result: { tools: typeof TOOLS } }).result.tools;
    expect(tools.map((t) => t.name)).toEqual(["get_services", "get_quote", "list_open_times", "request_booking"]);
    for (const t of tools) expect(t.inputSchema).toMatchObject({ type: "object", additionalProperties: false });
  });

  it("runs a tool and returns text plus structured content", async () => {
    const r = await call("tools/call", { name: "get_quote", arguments: { service: "deep", home: { sqft: 1200, bedrooms: 2, bathrooms: 1 } } });
    const result = (r.body as { result: { content: { text: string }[]; structuredContent: { total: number }; isError?: boolean } }).result;
    expect(result.isError).toBeUndefined();
    expect(result.structuredContent.total).toBe(500);
    expect(JSON.parse(result.content[0].text).total).toBe(500);
  });

  it("reports bad tool input as a tool error the assistant can read", async () => {
    const r = await call("tools/call", { name: "request_booking", arguments: { service: "deep" } });
    const result = (r.body as { result: { isError: boolean; content: { text: string }[] } }).result;
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).error.code).toBe("invalid_request");
  });

  it("checks the link limit before making a booking link", async () => {
    const before = vi.fn(async (tool: string) => (tool === "request_booking" ? 30 : 0));
    const r = await handleMcp(
      { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "request_booking", arguments: { service: "deep", home: { sqft: 1200, bedrooms: 2, bathrooms: 1 }, slot: { date: "2026-12-16", window: "morning" } } } },
      deps,
      before,
    );
    const text = (r.body as { result: { content: { text: string }[]; isError: boolean } }).result;
    expect(before).toHaveBeenCalledWith("request_booking");
    expect(text.isError).toBe(true);
    expect(text.content[0].text).toContain("rate_limited");
  });

  it("refuses unknown tools and methods, batches and junk", async () => {
    expect((await call("tools/call", { name: "book_and_pay" })).body).toMatchObject({ error: { code: -32602 } });
    expect((await call("server/discover")).body).toMatchObject({ error: { code: -32601 } });
    expect((await handleMcp([{ jsonrpc: "2.0", id: 1, method: "ping" }], deps)).status).toBe(400);
    expect((await handleMcp("hi", deps)).status).toBe(400);
    expect((await handleMcp({ id: 1, method: "ping" }, deps)).status).toBe(400);
    expect((await call("ping")).body).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
  });
});
