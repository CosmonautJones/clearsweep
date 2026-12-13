import { CORS_HEADERS, doorDeps } from "@/lib/assistant/server";
import { llmsTxt } from "@/lib/assistant/spec";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /llms.txt → a plain guide for AI assistants: what ScrubSite is and how to use the booking door. */
export function GET(request: Request) {
  return new Response(llmsTxt(doorDeps(request).origin), {
    headers: { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=300" },
  });
}
