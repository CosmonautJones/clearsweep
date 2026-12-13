import { CORS_HEADERS, doorDeps, preflight } from "@/lib/assistant/server";
import { openApi } from "@/lib/assistant/spec";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/assistant/v1/openapi.json → the assistant door as an OpenAPI 3.1 document. */
export function GET(request: Request) {
  return Response.json(openApi(doorDeps(request).origin), { headers: { ...CORS_HEADERS, "Cache-Control": "public, max-age=300" } });
}

export const OPTIONS = preflight;
