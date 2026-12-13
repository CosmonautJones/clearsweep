import { APP_VERSION } from "@/lib/version";
import { describeServices, getQuote, listOpenTimes, requestBooking, type DoorDeps, type DoorResult } from "./door";
import { CONDITIONS, FLOORING, SERVICES, WINDOW_KEYS } from "./input";

/**
 * 1.10.0: a small Model Context Protocol server over Streamable HTTP, answered statelessly with
 * plain JSON (no sessions, no server-sent events). It speaks the handshake versions below; a client
 * on a newer version that opens with `server/discover` gets "method not found" and falls back to
 * `initialize`, which the spec allows. The tools are the same four the REST door offers.
 */

export const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26"] as const;
const LATEST = PROTOCOL_VERSIONS[0];

type Json = Record<string, unknown>;
type Id = string | number | null;

const HOME_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["sqft", "bedrooms", "bathrooms"],
  properties: {
    sqft: { type: "integer", minimum: 300, maximum: 25000, description: "Finished square feet." },
    bedrooms: { type: "integer", minimum: 0, maximum: 25 },
    bathrooms: { type: "number", minimum: 0, maximum: 25, multipleOf: 0.5, description: "Half baths count as 0.5." },
    flooring: { type: "array", items: { type: "string", enum: [...FLOORING] }, maxItems: 5, description: "Main floor types." },
    condition: { type: "string", enum: [...CONDITIONS], default: "moderate", description: "How much work the home needs." },
  },
} as const;

const SLOT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["date", "window"],
  properties: {
    date: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "Local date in America/Detroit, YYYY-MM-DD." },
    window: { type: "string", enum: [...WINDOW_KEYS], description: "Arrival window." },
  },
} as const;

const SERVICE_SCHEMA = {
  type: "string",
  enum: [...SERVICES],
  description: "deep or move_out for a first clean. maintenance is priced as the Baseline Deep Clean a new customer books first.",
} as const;

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export const TOOLS = [
  {
    name: "get_services",
    title: "ScrubSite services and rules",
    description: "What ScrubSite cleans, the arrival windows, the deposit, cancellation, rush and travel rules, and how booking works. Call this first.",
    inputSchema: { type: "object", additionalProperties: false, properties: {} },
    annotations: READ_ONLY,
  },
  {
    name: "get_quote",
    title: "Price a clean",
    description: "Prices a first clean from the home's size, floors and condition, optionally at a date and window (adds a rush fee within the rush period). Travel fee is added later in the app from the address. Books nothing.",
    inputSchema: { type: "object", additionalProperties: false, required: ["service", "home"], properties: { service: SERVICE_SCHEMA, home: HOME_SCHEMA, slot: SLOT_SCHEMA } },
    annotations: READ_ONLY,
  },
  {
    name: "list_open_times",
    title: "List open arrival windows",
    description: "Arrival windows the customer can ask for, day by day (up to 14 days per call). Nothing is held.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        from: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$", description: "First day, YYYY-MM-DD (default today)." },
        days: { type: "integer", minimum: 1, maximum: 14, default: 7 },
      },
    },
    annotations: READ_ONLY,
  },
  {
    name: "request_booking",
    title: "Make a booking link for the customer",
    description: "Makes a link that opens ScrubSite with this clean filled in. Give the link to the customer: they sign in, add their address and pay the deposit themselves to book. This tool books, holds and charges nothing.",
    inputSchema: { type: "object", additionalProperties: false, required: ["service", "home", "slot"], properties: { service: SERVICE_SCHEMA, home: HOME_SCHEMA, slot: SLOT_SCHEMA } },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  },
] as const;

export const INSTRUCTIONS =
  "ScrubSite books home cleans around Ann Arbor and Ypsilanti, Michigan. Use get_services, then get_quote and list_open_times, then request_booking to get a link for the customer. " +
  "You can't book or pay: the customer confirms by opening the link, adding their address and paying the deposit in the app. New customers start with a Baseline Deep Clean.";

const ok = (id: Id, result: Json) => ({ jsonrpc: "2.0", id, result });
const err = (id: Id, code: number, message: string) => ({ jsonrpc: "2.0", id, error: { code, message } });

export type McpReply = { status: number; body: Json | null };

function toolResult(r: DoorResult) {
  const isError = r.status >= 400;
  return {
    content: [{ type: "text", text: JSON.stringify(r.body, null, 2) }],
    ...(isError ? { isError: true } : { structuredContent: r.body }),
  };
}

/** One JSON-RPC message in, one reply out (null body = a notification, answered 202). */
export async function handleMcp(message: unknown, deps: DoorDeps, beforeTool?: (tool: string) => Promise<number>): Promise<McpReply> {
  if (Array.isArray(message)) return { status: 400, body: err(null, -32600, "Batches are not supported.") };
  if (!message || typeof message !== "object") return { status: 400, body: err(null, -32600, "Invalid request.") };
  const m = message as Json;
  const idRaw = m.id;
  const hasId = typeof idRaw === "string" || typeof idRaw === "number";
  const id: Id = hasId ? (idRaw as string | number) : null;
  if (m.jsonrpc !== "2.0" || typeof m.method !== "string") {
    // A response or something else that isn't a request: nothing to answer.
    if (!("method" in m) && ("result" in m || "error" in m)) return { status: 202, body: null };
    return { status: 400, body: err(id, -32600, "Invalid request.") };
  }
  if (!hasId) return { status: 202, body: null }; // notifications/initialized, cancelled, ...

  const params = (m.params && typeof m.params === "object" ? m.params : {}) as Json;
  switch (m.method) {
    case "initialize": {
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : LATEST;
      const version = (PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : LATEST;
      return {
        status: 200,
        body: ok(id, {
          protocolVersion: version,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: "scrubsite", title: "ScrubSite booking", version: APP_VERSION },
          instructions: INSTRUCTIONS,
        }),
      };
    }
    case "ping":
      return { status: 200, body: ok(id, {}) };
    case "tools/list":
      return { status: 200, body: ok(id, { tools: TOOLS }) };
    case "tools/call": {
      const name = params.name;
      const args = params.arguments ?? {};
      if (typeof name !== "string" || !TOOLS.some((t) => t.name === name)) return { status: 200, body: err(id, -32602, `Unknown tool: ${String(name).slice(0, 60)}`) };
      if (beforeTool) {
        const wait = await beforeTool(name);
        if (wait > 0)
          return { status: 200, body: ok(id, toolResult({ status: 429, body: { error: { code: "rate_limited", message: `Too many requests. Wait ${Math.ceil(wait)} seconds and try again.` } } })) };
      }
      const r =
        name === "get_services"
          ? await describeServices(deps)
          : name === "get_quote"
            ? await getQuote(args, deps)
            : name === "list_open_times"
              ? await listOpenTimes(args, deps)
              : await requestBooking(args, deps);
      return { status: 200, body: ok(id, toolResult(r)) };
    }
    default:
      return { status: 200, body: err(id, -32601, `Method not found: ${m.method.slice(0, 60)}`) };
  }
}
