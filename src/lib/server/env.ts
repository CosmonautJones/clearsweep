type Env = Record<string, string | undefined>;

/**
 * A server setting, trimmed; null when unset or blank. Every secret and key the API routes read
 * themselves goes through this one function (Stripe, webhook, payments, signing, service-role,
 * notify and geocoding keys), so the side that signs and the side that verifies can never disagree
 * about a trailing newline pasted into the hosting dashboard. The optional notification delivery
 * settings (VAPID, Resend) are read by `lib/notify/config.ts`, which trims them the same way.
 */
export function serverEnv(name: string, env: Env = process.env): string | null {
  const value = env[name];
  return value && value.trim() ? value.trim() : null;
}
