import { PROVIDER_TIMEOUT_MS } from "./resend";

/**
 * Text messages (0.8). Sent through Twilio's REST API, and only when the server has a Twilio
 * account configured: with no keys every text is skipped and nothing else changes.
 *
 * Only two kinds of notification ever ask for a text (the database adds the `sms` channel to
 * them): the visit reminder and "your cleaner is on the way". A text goes only to someone who
 * turned texts on under Notifications (which records their consent) and has not replied STOP.
 */
export interface SmsConfig {
  accountSid: string;
  authToken: string;
  /** A Twilio number in E.164 form, or null when a Messaging Service sends instead. */
  from: string | null;
  /** A Twilio Messaging Service (needed for A2P 10DLC once the campaign is registered). */
  messagingServiceSid: string | null;
}

/** Twilio's error for a number that replied STOP: it can't be texted until it replies START. */
export const TWILIO_UNSUBSCRIBED = 21610;
/** A US mobile number as `set_sms_alerts` stores it. */
export const US_MOBILE = /^\+1[2-9]\d{2}[2-9]\d{6}$/;
/** Two text segments at most: a longer message is cut, never split into three. */
export const SMS_MAX_LENGTH = 300;
const STOP_LINE = "Reply STOP to opt out.";

export type SmsResult =
  | { ok: true }
  /** `reason` is short and safe to log: an HTTP status, a Twilio error code, `timeout` or `network`. */
  | { ok: false; reason: string; retryable: boolean; unsubscribed: boolean };

type Env = Record<string, string | undefined>;
const trimmed = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

/** Twilio is configured when the account, the token and a sender (number or service) are all set. */
export function smsConfigFromEnv(env: Env): SmsConfig | null {
  const accountSid = trimmed(env.TWILIO_ACCOUNT_SID);
  const authToken = trimmed(env.TWILIO_AUTH_TOKEN);
  const from = trimmed(env.TWILIO_FROM_NUMBER);
  const messagingServiceSid = trimmed(env.TWILIO_MESSAGING_SERVICE_SID);
  if (!accountSid || !/^AC[0-9a-fA-F]{32}$/.test(accountSid) || !authToken) return null;
  if (messagingServiceSid && /^MG[0-9a-fA-F]{32}$/.test(messagingServiceSid)) return { accountSid, authToken, from: null, messagingServiceSid };
  if (from && US_MOBILE.test(from)) return { accountSid, authToken, from, messagingServiceSid: null };
  return null;
}

/** "ClearSweep: <title>. <body> Reply STOP to opt out." — the brand first, as carriers expect. */
export function smsText(title: string, body: string): string {
  const clean = (s: string) => s.replace(/\s+/g, " ").trim();
  const t = clean(title).replace(/[.!?]+$/, "");
  const b = clean(body);
  const head = `ClearSweep: ${t}${t ? "." : ""}`;
  const room = SMS_MAX_LENGTH - head.length - STOP_LINE.length - 2;
  const middle = b.length > room ? `${b.slice(0, Math.max(0, room - 1)).trimEnd()}…` : b;
  return [head, middle, STOP_LINE].filter(Boolean).join(" ");
}

/** Who may get a text, from the profile columns `set_sms_alerts` writes. */
export function canText(profile: { sms_phone?: string | null; sms_consent_at?: string | null; sms_opted_out_at?: string | null } | null | undefined): boolean {
  return !!profile && !!profile.sms_consent_at && !profile.sms_opted_out_at && !!profile.sms_phone && US_MOBILE.test(profile.sms_phone);
}

/**
 * Sends one text. Resolves (never rejects). Twilio has no idempotency key, so a timeout or a
 * dropped connection (the text may have gone) is not retried: a missed reminder is better than
 * a doubled one. Rate limits and server errors are retried with the rest of the notification.
 */
export async function sendSms(config: SmsConfig, to: string, body: string, fetchImpl: typeof fetch = fetch): Promise<SmsResult> {
  const form = new URLSearchParams({ To: to, Body: body });
  if (config.messagingServiceSid) form.set("MessagingServiceSid", config.messagingServiceSid);
  else if (config.from) form.set("From", config.from);
  try {
    const res = await fetchImpl(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(config.accountSid)}/Messages.json`, {
      method: "POST",
      signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
      cache: "no-store",
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.accountSid}:${config.authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });
    if (res.ok) return { ok: true };
    // Only Twilio's numeric error code is read from the body, never its message.
    let code: number | null = null;
    try {
      const parsed = (await res.json()) as { code?: unknown };
      if (typeof parsed?.code === "number" && Number.isInteger(parsed.code)) code = parsed.code;
    } catch {
      /* not JSON */
    }
    return {
      ok: false,
      reason: code ? `${res.status}-${code}` : String(res.status),
      retryable: res.status === 429 || res.status >= 500,
      unsubscribed: code === TWILIO_UNSUBSCRIBED,
    };
  } catch (e) {
    const timedOut = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return { ok: false, reason: timedOut ? "timeout" : "network", retryable: false, unsubscribed: false };
  }
}
