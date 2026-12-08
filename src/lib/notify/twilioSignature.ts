import { createHmac, timingSafeEqual } from "node:crypto";

/** Twilio X-Twilio-Signature = base64(HMAC-SHA1(authToken, fullUrl + sorted(key + value))) */
export function verifyTwilioSignature(
  url: string,
  params: URLSearchParams,
  signature: string | null,
  authToken: string,
): boolean {
  if (!signature || !authToken) return false;
  const entries = [...params.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  let data = url;
  for (const [k, v] of entries) data += k + v;
  const expected = createHmac("sha1", authToken).update(data, "utf8").digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(signature, "base64");
  } catch {
    return false;
  }
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}
