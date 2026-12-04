import type { DispatchConfig } from "./dispatch";
import { smsConfigFromEnv } from "./sms";

type Env = Record<string, string | undefined>;

const trimmed = (v: string | undefined) => (v && v.trim() ? v.trim() : null);

/** web-push only accepts a `mailto:` or `https:` contact as the VAPID subject. */
export function vapidSubject(subject: string | null, appUrl: string): string | null {
  for (const candidate of [subject, appUrl]) {
    if (candidate && (/^mailto:.+@.+/.test(candidate) || /^https:\/\/.+/.test(candidate))) return candidate;
  }
  return null;
}

/**
 * Reads the optional delivery settings. A channel with an incomplete configuration is simply off.
 * `fallbackOrigin` (the origin the dispatch request arrived on) stands in for `APP_URL`.
 */
export function dispatchConfigFromEnv(env: Env, fallbackOrigin: string): DispatchConfig {
  const appUrl = (trimmed(env.APP_URL) ?? fallbackOrigin).replace(/\/+$/, "");
  const publicKey = trimmed(env.NEXT_PUBLIC_VAPID_PUBLIC_KEY);
  const privateKey = trimmed(env.VAPID_PRIVATE_KEY);
  const subject = vapidSubject(trimmed(env.VAPID_SUBJECT), appUrl);
  const apiKey = trimmed(env.RESEND_API_KEY);
  const from = trimmed(env.NOTIFY_FROM_EMAIL);
  return {
    appUrl,
    vapid: publicKey && privateKey && subject ? { publicKey, privateKey, subject } : null,
    email: apiKey && from ? { apiKey, from } : null,
    sms: smsConfigFromEnv(env),
  };
}
