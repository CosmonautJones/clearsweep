/**
 * Which push endpoints the server will ever send to. The same rule as
 * `public.push_endpoint_allowed()` in the database (20261130000018): the dispatcher re-checks it
 * so a row written before the rule existed, or by any other path, can never make the server
 * call an arbitrary host.
 */
const EXACT_HOSTS = new Set(["fcm.googleapis.com", "updates.push.services.mozilla.com"]);
const SUFFIX_HOSTS = [".push.apple.com", ".notify.windows.com"];
export const MAX_ENDPOINT_LENGTH = 1000;

/** True for a known push service's host name (lower case, no port). Never true for an IP literal. */
export function isAllowedPushHost(host: string): boolean {
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) return false;
  return EXACT_HOSTS.has(host) || SUFFIX_HOSTS.some((s) => host.endsWith(s));
}

/**
 * `https://` only, at most 1000 characters, no user info, no port other than 443, and a host on
 * the list. The authority is read from the text itself rather than trusting one URL parser, and
 * then has to agree with `new URL()` (which is what the HTTP client will follow).
 */
export function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT_LENGTH) return false;
  if (!endpoint.startsWith("https://") || /[\s\\\u0000-\u001f\u007f]/.test(endpoint)) return false;
  const authority = /^https:\/\/([^/?#]*)/.exec(endpoint)?.[1] ?? "";
  if (!authority || authority.includes("@")) return false;
  const host = authority.replace(/:443$/, "").toLowerCase();
  if (!isAllowedPushHost(host)) return false;
  try {
    const url = new URL(endpoint);
    return url.protocol === "https:" && url.username === "" && url.password === "" && url.port === "" && url.hostname === host;
  } catch {
    return false;
  }
}
