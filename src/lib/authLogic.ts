// Pure account / auth helpers: no React, no Supabase client, so everything here is unit-tested.
import type { CrewInviteInfo, Role } from "./types";

export const MIN_PASSWORD = 10;

/** Home route for each role. Use this everywhere routing depends on the signed-in role. */
export function homeFor(role: Role | null | undefined): "/customer" | "/crew" | "/owner" {
  return role === "crew" ? "/crew" : role === "owner" ? "/owner" : "/customer";
}

// ---------- Field validation (each returns an error message, or null when valid) ----------

export function passwordError(password: string): string | null {
  if (!password) return "Enter a password.";
  if (password.length < MIN_PASSWORD) return `Use at least ${MIN_PASSWORD} characters.`;
  if (password.length > 72) return "Use 72 characters or fewer.";
  return null;
}

export const normalizeEmail = (email: string) => email.trim().toLowerCase();

export function emailError(email: string): string | null {
  const e = email.trim();
  if (!e) return "Enter your email address.";
  if (e.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(e)) return "Enter a valid email address.";
  return null;
}

export function nameError(name: string): string | null {
  const n = name.trim();
  if (n.length < 2) return "Enter your full name.";
  if (n.length > 80) return "Use 80 characters or fewer.";
  return null;
}

/**
 * US phone → E.164 (`+17345550123`). Returns "" for an empty input and null when it isn't a
 * valid 10-digit US number (area code and exchange can't start with 0 or 1).
 */
export function normalizePhone(input: string): string | null {
  const raw = input.trim();
  if (!raw) return "";
  if (/[^\d\s().+-]/.test(raw)) return null;
  let digits = raw.replace(/\D/g, "");
  if (digits.length === 11 && digits.startsWith("1")) digits = digits.slice(1);
  if (digits.length !== 10 || !/^[2-9]\d{2}[2-9]\d{6}$/.test(digits)) return null;
  return `+1${digits}`;
}

export function phoneError(input: string, required = false): string | null {
  const p = normalizePhone(input);
  if (p === "") return required ? "Enter your mobile number." : null;
  if (p === null) return "Enter a 10-digit US phone number.";
  return null;
}

/** `+17345550123` → `(734) 555-0123`. Anything else is shown as stored. */
export function formatPhone(phone: string | null | undefined): string {
  if (!phone) return "";
  const m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(phone);
  return m ? `(${m[1]}) ${m[2]}-${m[3]}` : phone;
}

export function initialsOf(name: string | null | undefined): string {
  // "Jordan Lee · Sparkle Squad" is a person and their team: initials come from the person (JL).
  const person = (name ?? "").split("·")[0];
  const parts = person.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "";
  const first = [...parts[0]][0] ?? "";
  const last = parts.length > 1 ? ([...parts[parts.length - 1]][0] ?? "") : "";
  return (first + last).toUpperCase();
}

// ---------- Friendly error messages ----------

type ErrLike = { message?: unknown; code?: unknown; status?: unknown; name?: unknown };

const asErr = (e: unknown): ErrLike =>
  typeof e === "string" ? { message: e } : e && typeof e === "object" ? (e as ErrLike) : {};

const GENERIC = "Something went wrong. Please try again.";
export const OFFLINE_MESSAGE = "We couldn't reach ScrubSite. Check your connection and try again.";

function isNetworkError(e: ErrLike, msg: string): boolean {
  return (
    e.name === "AuthRetryableFetchError" ||
    e.status === 0 ||
    /failed to fetch|fetch failed|networkerror|network request failed|load failed/i.test(msg)
  );
}

/** Supabase Auth error → a sentence a customer can act on. Never echoes raw server text. */
export function authErrorMessage(error: unknown): string {
  const e = asErr(error);
  const code = typeof e.code === "string" ? e.code : "";
  const msg = typeof e.message === "string" ? e.message : "";
  const has = (re: RegExp) => re.test(msg);

  if (code === "invalid_credentials" || has(/invalid login credentials/i))
    return "That email and password don't match. Check them and try again.";
  if (code === "email_not_confirmed" || has(/email not confirmed/i))
    return "Confirm your email first — open the link we sent you, then log in.";
  if (code === "user_already_exists" || code === "email_exists" || has(/already (been )?registered/i))
    return "An account with this email already exists. Log in instead.";
  if (
    code === "over_email_send_rate_limit" ||
    code === "over_request_rate_limit" ||
    e.status === 429 ||
    has(/rate limit|too many requests|for security purposes, you can only request/i)
  )
    return "Too many attempts. Wait a minute, then try again.";
  if (code === "weak_password" || has(/password should be|weak password/i))
    return `Choose a stronger password — at least ${MIN_PASSWORD} characters.`;
  if (code === "same_password" || has(/different from the old password/i))
    return "Choose a password you haven't used here before.";
  if (code === "email_address_invalid" || code === "validation_failed" || has(/invalid email|unable to validate email/i))
    return "Enter a valid email address.";
  if (code === "signup_disabled" || code === "email_provider_disabled" || has(/signups? (are )?(not allowed|disabled)/i))
    return "New sign-ups are closed right now. Please contact BrightClean.";
  if (code === "user_banned") return "This account has been disabled. Please contact BrightClean.";
  if (
    code === "otp_expired" ||
    code === "flow_state_expired" ||
    code === "flow_state_not_found" ||
    code === "bad_code_verifier" ||
    has(/link is invalid or has expired|code verifier/i)
  )
    return "This link has expired or was already used. Request a new one.";
  if (code === "session_not_found" || code === "session_expired" || has(/auth session missing/i))
    return "Your session has ended. Log in again to continue.";
  if (isNetworkError(e, msg)) return OFFLINE_MESSAGE;
  return GENERIC;
}

/**
 * Database / RPC error → friendly text. Messages our own SQL functions raise (errcode P0001 or
 * the CS0xx family) are written for people and pass through; everything else is translated.
 */
export function rpcErrorMessage(error: unknown, fallback = GENERIC): string {
  const e = asErr(error);
  const code = typeof e.code === "string" ? e.code : "";
  const msg = typeof e.message === "string" ? e.message : "";
  if (code === "PGRST202" || code === "42883" || /could not find the function/i.test(msg))
    return "This feature isn't switched on yet — the database update is still pending.";
  if (code === "42501" || /permission denied|row-level security/i.test(msg)) return "You don't have access to do that.";
  if (isNetworkError(e, msg)) return OFFLINE_MESSAGE;
  if ((code === "P0001" || /^CS\d{3}$/.test(code)) && msg) return msg;
  return fallback;
}

/** True when an RPC failed only because the migration that adds it hasn't run yet. */
export function isMissingRpc(error: unknown): boolean {
  const e = asErr(error);
  return e.code === "PGRST202" || e.code === "42883" || /could not find the function/i.test(String(e.message ?? ""));
}

// ---------- Post-login destinations ----------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const isUuid = (v: string | null | undefined): v is string => !!v && UUID.test(v);

export const invitePath = (token: string) => `/invite/${token}`;

/** Token from an `/invite/<uuid>` path (query string ignored), else null. */
export function inviteTokenFromPath(path: string | null | undefined): string | null {
  const m = /^\/invite\/([^/?#]+)\/?(?:[?#].*)?$/.exec(path ?? "");
  return m && isUuid(m[1]) ? m[1].toLowerCase() : null;
}

/**
 * Sanitise a `?next=` value. Only same-site app paths are allowed (an invite, or a page inside one
 * of the three role areas) so a crafted link can never bounce a fresh login to another site.
 */
export function safeNext(next: string | null | undefined): string | null {
  if (!next || next.length > 300 || !next.startsWith("/") || next.startsWith("//") || /[\\\s]/.test(next)) return null;
  const token = inviteTokenFromPath(next);
  if (token) return invitePath(token);
  return /^\/(customer|crew|owner)(\/[A-Za-z0-9\-_/]*)?$/.test(next) ? next : null;
}

/** Where a signed-in user should land: an invite always wins, a role-area page only if it's theirs. */
export function afterAuthPath(role: Role | null | undefined, next: string | null | undefined): string {
  const safe = safeNext(next);
  const home = homeFor(role);
  if (!safe) return home;
  if (inviteTokenFromPath(safe)) return safe;
  return safe === home || safe.startsWith(home + "/") ? safe : home;
}

// ---------- Role guard ----------

export type GuardDecision = { kind: "wait" } | { kind: "allow" } | { kind: "redirect"; to: string };

/**
 * Decide what a role area (`/customer`, `/crew`, `/owner`) does with the current visitor.
 * Signed-out → `/login` (live) or `/` (demo). Wrong role → that role's own home.
 */
export function guardDecision(input: {
  loading: boolean;
  signedIn: boolean;
  role: Role | null | undefined;
  required: Role;
  live: boolean;
  /** Current path, kept as `?next=` on the live login redirect so the user returns to it. */
  path?: string | null;
}): GuardDecision {
  if (input.loading) return { kind: "wait" };
  if (!input.signedIn) {
    if (!input.live) return { kind: "redirect", to: "/" };
    const next = safeNext(input.path);
    return { kind: "redirect", to: next && next !== homeFor(input.required) ? `/login?next=${encodeURIComponent(next)}` : "/login" };
  }
  if (!input.role) return { kind: "wait" };
  if (input.role !== input.required) return { kind: "redirect", to: homeFor(input.role) };
  return { kind: "allow" };
}

/** A crew member the owner has deactivated: keeps assigned jobs, loses the open-job feed. */
export function isCrewPaused(profile: { role: Role; crew_active?: boolean | null } | null | undefined): boolean {
  return !!profile && profile.role === "crew" && profile.crew_active === false;
}

// ---------- Invite page ----------

export type InviteView = "invalid" | "signed_out" | "wrong_email" | "already_crew" | "not_eligible" | "ready";

/**
 * Which state `/invite/[token]` shows, given the invite lookup and who (if anyone) is signed in.
 * `emailMatches` comes from the database (1.9.0), which compares the signed-in account's address.
 */
export function inviteView(input: {
  valid: boolean;
  emailMatches: boolean | null | undefined;
  sessionEmail: string | null | undefined;
  role: Role | null | undefined;
}): InviteView {
  if (!input.sessionEmail) return input.valid ? "signed_out" : "invalid";
  if (input.role === "crew") return "already_crew";
  if (!input.valid) return "invalid";
  if (input.emailMatches !== true) return "wrong_email";
  if (input.role === "owner") return "not_eligible";
  return "ready";
}

/** Same hint as the database's `invite_email_hint`: `pat@example.com` → `p•••@example.com`. */
export function emailHint(email: string | null | undefined): string | null {
  const e = normalizeEmail(email ?? "");
  const at = e.indexOf("@");
  if (at < 1) return null;
  return `${e[0]}•••@${e.slice(at + 1)}`;
}

/** Whether a typed address could be the one an invite hints at (no hint: anything goes). */
export function fitsEmailHint(email: string, hint: string | null | undefined): boolean {
  return !hint || emailHint(email) === hint;
}

const firstWord = (s: string | null | undefined) => (s ?? "").trim().split(/\s+/)[0] || null;

/**
 * Reads a `crew_invite_info` answer. Understands the 1.9.0 shape and the older one (full email and
 * name), so the app works on either side of the migration; with the older one the match is worked
 * out here from the signed-in address.
 */
export function parseInviteInfo(data: unknown, sessionEmail: string | null | undefined): CrewInviteInfo {
  const d = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
  if ("email_hint" in d || "email_matches" in d) {
    const valid = d.valid === true;
    return {
      valid,
      first_name: valid ? str(d.first_name) : null,
      email_hint: valid ? str(d.email_hint) : null,
      email_matches: valid && typeof d.email_matches === "boolean" ? d.email_matches : null,
      email: valid && d.email_matches === true ? str(d.email) : null,
    };
  }
  const email = str(d.email);
  const valid = d.valid === true && !!email;
  if (!valid) return { valid: false, first_name: null, email_hint: null, email_matches: null, email: null };
  const matches = sessionEmail ? normalizeEmail(sessionEmail) === normalizeEmail(email) : null;
  return {
    valid,
    first_name: firstWord(str(d.full_name)),
    email_hint: emailHint(email),
    email_matches: matches,
    email: matches ? email : null,
  };
}

// ---------- Email confirmed while another account is signed in ----------

/** How long after its confirmation a signed-in account still counts as "the one just confirmed". */
export const JUST_CONFIRMED_MS = 10 * 60 * 1000;

export type ConfirmedView =
  | { kind: "none" }
  /** A confirmation link was opened, but this browser is signed in to another account. */
  | { kind: "other_account"; signedInAs: string; confirmed: string | null };

/**
 * What to say when an email-confirmation link lands (`?confirmed=1`) on a browser that is already
 * signed in. The link itself does not sign anyone in here, so the session may belong to a different
 * account than the one just confirmed: then we say so instead of silently carrying on in the old one.
 *
 * `pendingEmail` is the address that signed up on this device (when it did): a mismatch is certain.
 * Without it, the signed-in account counts as the confirmed one only when its own email was
 * confirmed within the last few minutes.
 */
export function confirmedView(input: {
  confirmedParam: boolean;
  sessionEmail: string | null | undefined;
  sessionConfirmedAt: string | null | undefined;
  pendingEmail: string | null | undefined;
  now?: Date;
}): ConfirmedView {
  if (!input.confirmedParam || !input.sessionEmail) return { kind: "none" };
  const signedInAs = normalizeEmail(input.sessionEmail);
  if (input.pendingEmail) {
    const pending = normalizeEmail(input.pendingEmail);
    return pending === signedInAs ? { kind: "none" } : { kind: "other_account", signedInAs, confirmed: pending };
  }
  const at = input.sessionConfirmedAt ? new Date(input.sessionConfirmedAt).getTime() : NaN;
  const now = (input.now ?? new Date()).getTime();
  if (Number.isFinite(at) && now - at >= 0 && now - at < JUST_CONFIRMED_MS) return { kind: "none" };
  return { kind: "other_account", signedInAs, confirmed: null };
}

/**
 * Supabase sends failed email links back with `error` / `error_code` / `error_description` in the
 * query string or the hash. Returns a friendly sentence when the URL carries one, else null.
 */
export function authLinkError(search: string, hash: string): string | null {
  for (const part of [search.replace(/^\?/, ""), hash.replace(/^#/, "")]) {
    if (!part) continue;
    const p = new URLSearchParams(part);
    const code = p.get("error_code");
    const description = p.get("error_description");
    if (!code && !description && !p.get("error")) continue;
    const friendly = authErrorMessage({ code: code ?? "", message: description ?? "" });
    return friendly === authErrorMessage({})
      ? "This link has expired or was already used. Request a new one."
      : friendly;
  }
  return null;
}
