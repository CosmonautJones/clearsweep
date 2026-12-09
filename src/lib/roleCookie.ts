import { ROLE_COOKIE } from "./pageGuard";
import type { Role } from "./types";

/**
 * The cookie the page guard (src/middleware.ts) reads to send a wrong-role visitor home early.
 * It only steers navigation: changing it by hand shows nothing the database would not show anyway.
 */
export function roleCookieValue(role: Role | null, secure: boolean): string {
  const flags = `Path=/; SameSite=Lax${secure ? "; Secure" : ""}`;
  return role ? `${ROLE_COOKIE}=${role}; Max-Age=2592000; ${flags}` : `${ROLE_COOKIE}=; Max-Age=0; ${flags}`;
}

/** Writes (or with null, clears) the role cookie. No-op outside the browser. */
export function rememberRole(role: Role | null) {
  if (typeof document === "undefined") return;
  document.cookie = roleCookieValue(role, window.location.protocol === "https:");
}
