import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time comparison of the `x-notify-secret` header with `NOTIFY_SECRET`.
 * Both sides are hashed first so the comparison never depends on either value's length.
 */
export function secretMatches(provided: string | null | undefined, expected: string | null | undefined): boolean {
  if (!provided || !expected) return false;
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}
