/**
 * Two-step sign-in (TOTP) for the owner. Supabase reports an "assurance level": aal1 after a password,
 * aal2 after a code from an authenticator app. When the account has a verified factor, nextLevel is aal2.
 * The database (public.is_owner) refuses owner access at aal1 once a factor is verified, so the app
 * asks for the code before showing any owner screen.
 */
export type Aal = string | null | undefined;

export function needsSecondStep(level: { currentLevel?: Aal; nextLevel?: Aal } | null | undefined): boolean {
  return !!level && level.nextLevel === "aal2" && level.currentLevel !== "aal2";
}

/** Authenticator apps show six digits, often with a space in the middle. */
export function cleanCode(raw: string): string {
  return raw.replace(/\D/g, "").slice(0, 6);
}

export function codeReady(raw: string): boolean {
  return cleanCode(raw).length === 6;
}

/** "JBSW Y3DP EHPK 3PXP": the secret in groups of four, easier to type into an app by hand. */
export function groupSecret(secret: string): string {
  return secret.replace(/\s+/g, "").replace(/(.{4})/g, "$1 ").trim();
}

/** Supabase's wording for a wrong or stale code is technical; say it plainly. */
export function mfaErrorMessage(message: string | null | undefined): string {
  const m = (message ?? "").toLowerCase();
  if (/invalid|expired|challenge/.test(m)) return "That code didn't work. Codes change every 30 seconds: try the newest one.";
  if (/rate|too many/.test(m)) return "Too many tries. Wait a minute, then try again.";
  if (/network|fetch/.test(m)) return "Couldn't reach the server. Check your connection and try again.";
  return message || "Something went wrong. Try again.";
}
