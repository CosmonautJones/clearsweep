import type { RenderedEmail } from "./email";

export const RESEND_ENDPOINT = "https://api.resend.com/emails";
export const PROVIDER_TIMEOUT_MS = 8000;

export type SendResult = { ok: true } | { ok: false; reason: string };

/**
 * Sends one email through Resend's REST API. Resolves (never rejects) with a short reason on
 * failure: an HTTP status, `timeout` or `network`. The provider's response body is never read.
 */
export async function sendEmail(input: {
  apiKey: string;
  from: string;
  to: string;
  email: RenderedEmail;
  /** Makes a retry of the same notification a no-op on Resend's side. */
  idempotencyKey?: string;
}): Promise<SendResult> {
  try {
    const res = await fetch(RESEND_ENDPOINT, {
      method: "POST",
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      cache: "no-store",
      headers: {
        Authorization: `Bearer ${input.apiKey}`,
        "Content-Type": "application/json",
        ...(input.idempotencyKey ? { "Idempotency-Key": input.idempotencyKey } : {}),
      },
      body: JSON.stringify({
        from: input.from,
        to: [input.to],
        subject: input.email.subject,
        html: input.email.html,
        text: input.email.text,
      }),
    });
    return res.ok ? { ok: true } : { ok: false, reason: String(res.status) };
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return { ok: false, reason: timedOut ? "timeout" : "network" };
  }
}
