import { requestBooking } from "@/lib/assistant/door";
import { answer, checkLimits, doorDeps, jsonBody, preflight, tooMany } from "@/lib/assistant/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/assistant/v1/booking-requests {service, home, slot} → a link for the customer. Nothing is
 * stored, held or charged: the customer books by opening the link and paying the deposit in the app.
 */
export async function POST(request: Request) {
  const wait = await checkLimits(request, "link");
  if (wait > 0) return tooMany(wait);
  const body = await jsonBody(request);
  if (!body.ok) return body.response;
  return answer(await requestBooking(body.value, doorDeps(request)));
}

export const OPTIONS = preflight;
