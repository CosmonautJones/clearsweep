/** Client-side helpers for the bell and the push toggle. Pure, no browser globals. */

/**
 * True when PostgREST/Postgres says the relation or function isn't there yet
 * (PGRST205 table missing from the schema cache, 42P01 undefined table, PGRST202 / 42883 missing function).
 * The public demo runs this code before the notifications migration lands.
 */
export function isMissingSchema(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === "PGRST205" || code === "42P01" || code === "PGRST202" || code === "42883";
}

/** Unread badge text: "" for none, the count up to 9, then "9+". */
export function badgeLabel(unread: number): string {
  if (!Number.isFinite(unread) || unread <= 0) return "";
  return unread > 9 ? "9+" : String(Math.floor(unread));
}

/** VAPID public key (base64url, as web-push prints it) → the bytes PushManager.subscribe wants. */
export function urlBase64ToUint8Array(base64url: string): Uint8Array<ArrayBuffer> {
  const clean = base64url.trim().replace(/=+$/, "");
  if (!clean || /[^A-Za-z0-9_-]/.test(clean)) throw new Error("Invalid base64url value");
  const base64 = clean.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(clean.length / 4) * 4, "=");
  const raw = atob(base64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** The configured key as bytes, or null when unset / not an uncompressed P-256 point (65 bytes). */
export function vapidKeyBytes(key: string | null | undefined): Uint8Array<ArrayBuffer> | null {
  if (!key) return null;
  try {
    const bytes = urlBase64ToUint8Array(key);
    return bytes.length === 65 && bytes[0] === 4 ? bytes : null;
  } catch {
    return null;
  }
}

export interface PushEnvironment {
  hasServiceWorker: boolean;
  hasPushManager: boolean;
  hasNotification: boolean;
  userAgent: string;
  platform?: string;
  maxTouchPoints?: number;
  /** Launched from the home screen (display-mode: standalone or navigator.standalone). */
  standalone: boolean;
}

export type PushSupport = "ok" | "needs-install" | "unsupported";

/** iPhone / iPod / iPad, including iPadOS which calls itself a Mac. */
export function isIos(env: Pick<PushEnvironment, "userAgent" | "platform" | "maxTouchPoints">): boolean {
  return /iPad|iPhone|iPod/.test(env.userAgent) || (env.platform === "MacIntel" && (env.maxTouchPoints ?? 0) > 1);
}

/** iOS only offers web push to apps added to the Home Screen; everywhere else it's the three APIs or nothing. */
export function detectPushSupport(env: PushEnvironment): PushSupport {
  if (isIos(env) && !env.standalone) return "needs-install";
  return env.hasServiceWorker && env.hasPushManager && env.hasNotification ? "ok" : "unsupported";
}

export type PushState = "unsupported" | "needs-install" | "denied" | "off" | "on";

export function pushStateFor(support: PushSupport, permission: string | null, subscribed: boolean): PushState {
  if (support !== "ok") return support;
  if (permission === "denied") return "denied";
  return permission === "granted" && subscribed ? "on" : "off";
}
