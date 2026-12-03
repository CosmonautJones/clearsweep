"use client";

import { emailError, normalizeEmail } from "@/lib/authLogic";

// The email that signed up on this device and still has to be confirmed. Lets the login screen tell
// "you confirmed B, but this browser is signed in as A" apart from an ordinary confirmation.
const KEY = "clearsweep.signup";
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export function rememberSignup(email: string) {
  try {
    if (!emailError(email)) localStorage.setItem(KEY, JSON.stringify({ email: normalizeEmail(email), at: Date.now() }));
  } catch {}
}

export function pendingSignup(): string | null {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as { email?: unknown; at?: unknown };
    if (typeof v.email === "string" && !emailError(v.email) && typeof v.at === "number" && Date.now() - v.at < MAX_AGE_MS) return v.email;
    localStorage.removeItem(KEY);
  } catch {}
  return null;
}

export function forgetSignup() {
  try {
    localStorage.removeItem(KEY);
  } catch {}
}
