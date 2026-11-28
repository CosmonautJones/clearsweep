"use client";

import { isUuid } from "@/lib/authLogic";

// A crew invite the visitor opened while signed out. Kept on the device so the invite survives
// sign-up → email confirmation → login even when the confirmation link opens in a fresh tab.
const KEY = "clearsweep.invite";
const MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function rememberInvite(token: string) {
  try {
    if (isUuid(token)) localStorage.setItem(KEY, JSON.stringify({ token, at: Date.now() }));
  } catch {}
}

export function pendingInvite(): string | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { token?: unknown; at?: unknown };
    if (typeof v.token === "string" && isUuid(v.token) && typeof v.at === "number" && Date.now() - v.at < MAX_AGE_MS) return v.token;
    localStorage.removeItem(KEY);
  } catch {}
  return null;
}

export function forgetInvite() {
  try {
    localStorage.removeItem(KEY);
  } catch {}
}
