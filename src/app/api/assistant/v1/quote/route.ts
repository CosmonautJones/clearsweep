import { getQuote } from "@/lib/assistant/door";
import { answer, checkLimits, doorDeps, jsonBody, preflight, tooMany } from "@/lib/assistant/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** POST /api/assistant/v1/quote {service, home, slot?} → the first clean's price. Books nothing. */
export async function POST(request: Request) {
  const wait = await checkLimits(request, "read");
  if (wait > 0) return tooMany(wait);
  const body = await jsonBody(request);
  if (!body.ok) return body.response;
  return answer(await getQuote(body.value, doorDeps(request)));
}

export const OPTIONS = preflight;
