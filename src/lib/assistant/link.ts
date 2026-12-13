import { CONDITIONS, FLOORING, SERVICES, WINDOW_KEYS, type AssistService } from "./constants";
import type { AssistHome, AssistSlot } from "./input";

/**
 * 1.10.0: the booking link an AI assistant hands to its customer.
 *
 * The link carries only what the assistant was told about the home and the time it asked for,
 * packed into the path (`/customer/book/assist/<code>`) so it survives the sign-in and sign-up
 * redirects, which keep a path but drop a query string. It holds no address, name, price or
 * anything secret, and it is not trusted for anything: the booking screen fills itself in from it,
 * the customer checks and changes anything, adds the address, and the price is worked out again by
 * the server. Nothing is booked, held or charged until the customer pays the deposit themselves.
 *
 * Works in the browser and on the server (no Node APIs).
 */

export const ASSIST_PATH = "/customer/book/assist";
/** Codes are short: base64url of a small JSON object. Anything longer is refused unread. */
export const MAX_CODE_LENGTH = 240;

export interface AssistPrefill {
  service: AssistService;
  home: AssistHome;
  slot: AssistSlot | null;
}

const KEYS = new Set(["v", "s", "sq", "bd", "ba", "fl", "c", "d", "w"]);
const isInt = (x: unknown, min: number, max: number): x is number => Number.isInteger(x) && (x as number) >= min && (x as number) <= max;
const oneOf = <T extends string>(list: readonly T[], x: unknown): x is T => typeof x === "string" && (list as readonly string[]).includes(x);

/** The packed form, checked field by field (same limits as the door's input rules). */
function unpack(raw: unknown): AssistPrefill | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (Object.keys(v).some((k) => !KEYS.has(k)) || v.v !== 1) return null;
  if (!oneOf(SERVICES, v.s) || !isInt(v.sq, 300, 25000) || !isInt(v.bd, 0, 25) || !oneOf(CONDITIONS, v.c)) return null;
  if (typeof v.ba !== "number" || !isInt(v.ba * 2, 0, 50)) return null;
  if (!Array.isArray(v.fl) || v.fl.length > 5 || !v.fl.every((f) => oneOf(FLOORING, f))) return null;
  const hasD = v.d !== undefined;
  const hasW = v.w !== undefined;
  if (hasD !== hasW) return null;
  if (hasD && (typeof v.d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v.d) || !oneOf(WINDOW_KEYS, v.w))) return null;
  return {
    service: v.s as AssistService,
    home: { sqft: v.sq as number, bedrooms: v.bd as number, bathrooms: v.ba, flooring: v.fl as AssistHome["flooring"], condition: v.c as AssistHome["condition"] },
    slot: hasD ? { date: v.d as string, window: v.w as string } : null,
  };
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(code: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(code)) return null;
  try {
    const b64 = code.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
    return new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
  } catch {
    return null;
  }
}

export function encodeAssist(p: AssistPrefill): string {
  return toBase64Url(
    JSON.stringify({
      v: 1,
      s: p.service,
      sq: p.home.sqft,
      bd: p.home.bedrooms,
      ba: p.home.bathrooms,
      fl: [...new Set(p.home.flooring)],
      c: p.home.condition,
      ...(p.slot ? { d: p.slot.date, w: p.slot.window } : {}),
    }),
  );
}

/** The prefill a code carries, or null for anything that isn't a well-formed code. Never throws. */
export function decodeAssist(code: string | null | undefined): AssistPrefill | null {
  if (!code || code.length > MAX_CODE_LENGTH) return null;
  const text = fromBase64Url(code);
  if (!text) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  return unpack(raw);
}

export function assistPath(p: AssistPrefill): string {
  return `${ASSIST_PATH}/${encodeAssist(p)}`;
}

/** The ISO date (YYYY-MM-DD) as the booking screen's own day key ("2026-12-3"). */
export function dayKeyOf(isoDate: string): string {
  const [y, m, d] = isoDate.split("-").map(Number);
  return `${y}-${m}-${d}`;
}
