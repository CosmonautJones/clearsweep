import { describeServices } from "@/lib/assistant/door";
import { answer, checkLimits, doorDeps, preflight, tooMany } from "@/lib/assistant/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** GET /api/assistant/v1/services → what ScrubSite cleans, the windows and the booking rules. */
export async function GET(request: Request) {
  const wait = await checkLimits(request, "read");
  if (wait > 0) return tooMany(wait);
  return answer(await describeServices(doorDeps(request)));
}

export const OPTIONS = preflight;
