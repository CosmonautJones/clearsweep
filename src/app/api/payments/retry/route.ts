import { isUuid } from "@/lib/payments/checkout";
import type { RetryPaymentResponse } from "@/lib/payments/contract";
import { PayError } from "@/lib/payments/errors";
import { customerRoute } from "@/lib/payments/handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * POST /api/payments/retry — signed-in customer. Body: `{job_id}`. Queues the failed balance (or
 * visit deposit) of the customer's own job again; the database decides whether there is one.
 */
export function POST(request: Request) {
  return customerRoute(request, "retry", async ({ deps, userId, body }) => {
    if (!isUuid(body.job_id)) throw new PayError(400, "invalid_request", "Check the request and try again.");
    await deps.db.queueBalanceRetry(userId, body.job_id.toLowerCase());
    return { status: 200, body: { queued: true } satisfies RetryPaymentResponse };
  });
}
