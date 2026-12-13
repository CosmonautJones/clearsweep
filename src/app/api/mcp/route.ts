import { handleMcp } from "@/lib/assistant/mcp";
import { CORS_HEADERS, checkLimits, checkLinkLimit, doorDeps, preflight, tooMany } from "@/lib/assistant/server";
import { json, readBody } from "@/lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/mcp: the ScrubSite booking tools as a remote MCP server (Streamable HTTP, JSON replies,
 * no sessions). Every message counts toward the caller's limit; a booking link also counts toward
 * the daily link cap.
 */
export async function POST(request: Request) {
  const wait = await checkLimits(request, "read");
  if (wait > 0) return tooMany(wait);
  const text = await readBody(request, 64 * 1024);
  if (text === null) return json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Request too large." } }, 413, CORS_HEADERS);
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error." } }, 400, CORS_HEADERS);
  }
  const deps = doorDeps(request);
  const reply = await handleMcp(message, deps, (tool) => (tool === "request_booking" ? checkLinkLimit(request) : Promise.resolve(0)));
  if (!reply.body) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return json(reply.body, reply.status, CORS_HEADERS);
}

/** No server-to-client stream and no sessions: both are optional in the spec. */
export function GET() {
  return new Response(null, { status: 405, headers: { ...CORS_HEADERS, Allow: "POST, OPTIONS" } });
}
export const DELETE = GET;
export const OPTIONS = preflight;
