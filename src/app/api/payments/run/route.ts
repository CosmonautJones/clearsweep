import { secretMatches } from "@/lib/notify/auth";
import { fail, notConfigured, paymentsDeps } from "@/lib/payments/handler";
import { PayError, logPayments } from "@/lib/payments/errors";
import { RunError, runTasks } from "@/lib/payments/tasks";
import { serverEnv } from "@/lib/server/env";
import { json } from "@/lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * POST /api/payments/run — called by the database (pg_net on queueing + cron) with `x-payments-secret`.
 * Charges due balances and visit deposits off-session and sends queued refunds: at most 20 tasks,
 * one at a time, inside 45 s. → `{processed, succeeded, failed, pending}` (counts only).
 */
export async function POST(request: Request) {
  const secret = serverEnv("PAYMENTS_SECRET");
  const deps = paymentsDeps();
  if (!secret || !deps) return notConfigured();
  if (!secretMatches(request.headers.get("x-payments-secret"), secret)) return fail(new PayError(401, "unauthorized", "Unauthorized"));
  try {
    return json((await runTasks(deps)).summary);
  } catch (e) {
    logPayments(e instanceof RunError ? e.message : "run failed");
    return fail(new PayError(500, "server_error", "Payment run failed"));
  }
}
