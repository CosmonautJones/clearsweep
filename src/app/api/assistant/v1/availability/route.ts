import { listOpenTimes } from "@/lib/assistant/door";
import { answer, checkLimits, doorDeps, preflight, tooMany } from "@/lib/assistant/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/assistant/v1/availability?from=YYYY-MM-DD&days=7 → open arrival windows. Holds nothing. */
export async function GET(request: Request) {
  const wait = await checkLimits(request, "read");
  if (wait > 0) return tooMany(wait);
  const q = new URL(request.url).searchParams;
  const input: Record<string, unknown> = {};
  if (q.has("from")) input.from = q.get("from");
  if (q.has("days")) input.days = q.get("days");
  return answer(await listOpenTimes(input, doorDeps(request)));
}

export const OPTIONS = preflight;
