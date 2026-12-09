import { guardDecision } from "./authLogic";
import type { Role } from "./types";

/**
 * Server-side page guard (1.9.0), used by `src/middleware.ts` before a role area renders.
 *
 * This is only about what the visitor sees first. The database (row level security and the
 * owner checks) still decides what anyone can read or change. So the guard reads the browser's
 * own cookies without calling Supabase: no network, no token refresh, nothing to race the app.
 * When it can't tell, it lets the page load and the in-app guard (AppShell) decides as before.
 */

/** Set by AuthProvider whenever the profile loads; cleared on sign-out or account switch. */
export const ROLE_COOKIE = "ss_role";
const ROLES: readonly Role[] = ["customer", "crew", "owner"];
const AREAS: Record<string, Role> = { customer: "customer", crew: "crew", owner: "owner" };

/** The cookie name supabase-js uses for the session (`sb-<project ref>-auth-token`). */
export function authStorageKey(supabaseUrl: string | undefined): string | null {
  if (!supabaseUrl) return null;
  try {
    return `sb-${new URL(supabaseUrl).hostname.split(".")[0]}-auth-token`;
  } catch {
    return null;
  }
}

function fromBase64Url(text: string): string | null {
  try {
    const b64 = text.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const bin = atob(padded);
    const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/**
 * True when the cookies hold a Supabase session with a refresh token (an expired access token
 * still counts: the app refreshes it). Handles the `.0`, `.1` chunks and the `base64-` prefix.
 */
export function hasSessionCookie(get: (name: string) => string | undefined, storageKey: string): boolean {
  let raw = get(storageKey);
  if (raw === undefined) {
    const parts: string[] = [];
    for (let i = 0; i < 20; i++) {
      const part = get(`${storageKey}.${i}`);
      if (part === undefined) break;
      parts.push(part);
    }
    if (!parts.length) return false;
    raw = parts.join("");
  }
  const text = raw.startsWith("base64-") ? fromBase64Url(raw.slice("base64-".length)) : raw;
  if (!text) return false;
  try {
    const session = JSON.parse(text) as unknown;
    const s = (Array.isArray(session) ? { refresh_token: session[1] } : session) as { refresh_token?: unknown } | null;
    return !!s && typeof s.refresh_token === "string" && s.refresh_token.length > 0;
  } catch {
    return false;
  }
}

export function roleFromCookie(value: string | undefined): Role | null {
  return value && (ROLES as readonly string[]).includes(value) ? (value as Role) : null;
}

/** Which role area a path is in, or null for every other page. */
export function areaOf(path: string): Role | null {
  const m = /^\/(customer|crew|owner)(?:\/|$)/.exec(path);
  return m ? AREAS[m[1]] : null;
}

/**
 * Where to send this request before the page renders, or null to let it load.
 * Same rules as the in-app guard: signed out → /login (live) or / (demo); wrong role → own home.
 */
export function pageGuard(input: {
  path: string;
  get: (name: string) => string | undefined;
  supabaseUrl: string | undefined;
  live: boolean;
}): string | null {
  const required = areaOf(input.path);
  if (!required) return null;
  const key = authStorageKey(input.supabaseUrl);
  if (!key) return null;
  const signedIn = hasSessionCookie(input.get, key);
  const decision = guardDecision({
    loading: false,
    signedIn,
    role: signedIn ? roleFromCookie(input.get(ROLE_COOKIE)) : null,
    required,
    live: input.live,
    path: input.path,
  });
  return decision.kind === "redirect" ? decision.to : null;
}
