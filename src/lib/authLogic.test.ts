import { describe, expect, it } from "vitest";
import {
  JUST_CONFIRMED_MS,
  MIN_PASSWORD,
  OFFLINE_MESSAGE,
  afterAuthPath,
  authErrorMessage,
  authLinkError,
  confirmedView,
  emailError,
  formatPhone,
  guardDecision,
  homeFor,
  initialsOf,
  inviteTokenFromPath,
  inviteView,
  emailHint,
  fitsEmailHint,
  parseInviteInfo,
  isCrewPaused,
  isMissingRpc,
  nameError,
  normalizeEmail,
  normalizePhone,
  passwordError,
  phoneError,
  rpcErrorMessage,
  safeNext,
} from "./authLogic";

const TOKEN = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

describe("passwordError", () => {
  it("requires at least 10 characters", () => {
    expect(MIN_PASSWORD).toBe(10);
    expect(passwordError("")).toMatch(/enter a password/i);
    expect(passwordError("123456789")).toMatch(/at least 10/);
    expect(passwordError("1234567890")).toBeNull();
    expect(passwordError("correct horse battery")).toBeNull();
  });
  it("rejects passwords longer than the 72-character limit", () => {
    expect(passwordError("x".repeat(72))).toBeNull();
    expect(passwordError("x".repeat(73))).toMatch(/72/);
  });
});

describe("field validation", () => {
  it("validates email shape and normalises case / whitespace", () => {
    expect(emailError("")).toMatch(/enter your email/i);
    expect(emailError("nope")).toMatch(/valid email/i);
    expect(emailError("a@b")).toMatch(/valid email/i);
    expect(emailError("a b@c.com")).toMatch(/valid email/i);
    expect(emailError("  Jo@Example.com ")).toBeNull();
    expect(normalizeEmail("  Jo@Example.com ")).toBe("jo@example.com");
  });
  it("validates names", () => {
    expect(nameError(" a ")).toMatch(/full name/i);
    expect(nameError("Jo Lee")).toBeNull();
    expect(nameError("x".repeat(81))).toMatch(/80/);
  });
  it("normalises US phone numbers to E.164", () => {
    expect(normalizePhone("")).toBe("");
    expect(normalizePhone("(734) 555-0123")).toBe("+17345550123");
    expect(normalizePhone("734.555.0123")).toBe("+17345550123");
    expect(normalizePhone("+1 734 555 0123")).toBe("+17345550123");
    expect(normalizePhone("1-734-555-0123")).toBe("+17345550123");
    expect(normalizePhone("555-0123")).toBeNull();
    expect(normalizePhone("134 555 0123")).toBeNull();
    expect(normalizePhone("734 155 0123")).toBeNull();
    expect(normalizePhone("call me")).toBeNull();
    expect(normalizePhone("734555012345")).toBeNull();
  });
  it("reports phone errors, optional unless required", () => {
    expect(phoneError("")).toBeNull();
    expect(phoneError("", true)).toMatch(/mobile number/i);
    expect(phoneError("123")).toMatch(/10-digit/);
    expect(phoneError("7345550123", true)).toBeNull();
  });
  it("formats stored phones and initials", () => {
    expect(formatPhone("+17345550123")).toBe("(734) 555-0123");
    expect(formatPhone("+442071234567")).toBe("+442071234567");
    expect(formatPhone(null)).toBe("");
    expect(initialsOf("Jordan Lee")).toBe("JL");
    expect(initialsOf("Jordan Lee · Sparkle Squad")).toBe("JL");
    expect(initialsOf("  maria de la cruz ")).toBe("MC");
    expect(initialsOf("Cher")).toBe("C");
    expect(initialsOf("")).toBe("");
  });
});

describe("authErrorMessage", () => {
  it("maps wrong credentials", () => {
    expect(authErrorMessage({ code: "invalid_credentials", message: "Invalid login credentials", status: 400 })).toMatch(/don't match/);
    expect(authErrorMessage({ message: "Invalid login credentials" })).toMatch(/don't match/);
  });
  it("maps unconfirmed email", () => {
    expect(authErrorMessage({ code: "email_not_confirmed", message: "Email not confirmed" })).toMatch(/confirm your email/i);
    expect(authErrorMessage(new Error("Email not confirmed"))).toMatch(/confirm your email/i);
  });
  it("maps an already-registered email", () => {
    expect(authErrorMessage({ code: "user_already_exists", message: "User already registered" })).toMatch(/already exists/);
    expect(authErrorMessage({ code: "email_exists" })).toMatch(/already exists/);
    expect(authErrorMessage({ message: "User already registered" })).toMatch(/log in instead/i);
  });
  it("maps rate limits", () => {
    expect(authErrorMessage({ code: "over_email_send_rate_limit", status: 429 })).toMatch(/too many attempts/i);
    expect(authErrorMessage({ code: "over_request_rate_limit" })).toMatch(/too many attempts/i);
    expect(authErrorMessage({ status: 429, message: "whatever" })).toMatch(/too many attempts/i);
    expect(authErrorMessage({ message: "For security purposes, you can only request this after 42 seconds." })).toMatch(/too many attempts/i);
  });
  it("maps weak / reused passwords and bad emails", () => {
    expect(authErrorMessage({ code: "weak_password", message: "Password should be at least 10 characters." })).toMatch(/at least 10/);
    expect(authErrorMessage({ code: "same_password" })).toMatch(/haven't used/);
    expect(authErrorMessage({ code: "email_address_invalid" })).toMatch(/valid email/);
  });
  it("maps dead links and lost sessions", () => {
    expect(authErrorMessage({ code: "otp_expired", message: "Email link is invalid or has expired" })).toMatch(/expired/);
    expect(authErrorMessage({ code: "flow_state_not_found" })).toMatch(/expired/);
    expect(authErrorMessage({ name: "AuthSessionMissingError", message: "Auth session missing!" })).toMatch(/log in again/i);
  });
  it("maps network failures", () => {
    expect(authErrorMessage(new TypeError("Failed to fetch"))).toBe(OFFLINE_MESSAGE);
    expect(authErrorMessage({ name: "AuthRetryableFetchError", message: "", status: 0 })).toBe(OFFLINE_MESSAGE);
  });
  it("never leaks unknown server text", () => {
    const m = authErrorMessage({ message: 'relation "auth.users" does not exist', status: 500 });
    expect(m).toBe("Something went wrong. Please try again.");
    expect(authErrorMessage(null)).toBe("Something went wrong. Please try again.");
    expect(authErrorMessage(undefined)).toBe("Something went wrong. Please try again.");
  });
});

describe("authLinkError", () => {
  it("returns null for a clean URL", () => {
    expect(authLinkError("?confirmed=1", "")).toBeNull();
    expect(authLinkError("", "")).toBeNull();
  });
  it("reads errors from the query string or the hash", () => {
    const q = "?error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid+or+has+expired";
    expect(authLinkError(q, "")).toMatch(/expired/);
    expect(authLinkError("", "#" + q.slice(1))).toMatch(/expired/);
    expect(authLinkError("?error=server_error&error_description=boom", "")).toMatch(/expired or was already used/);
  });
});

describe("rpcErrorMessage", () => {
  it("explains a function that hasn't been migrated yet", () => {
    const e = { code: "PGRST202", message: "Could not find the function public.list_crew without parameters in the schema cache" };
    expect(rpcErrorMessage(e)).toMatch(/isn't switched on yet/);
    expect(isMissingRpc(e)).toBe(true);
    expect(isMissingRpc({ code: "P0001", message: "Owner only" })).toBe(false);
  });
  it("passes through messages raised by our own SQL", () => {
    expect(rpcErrorMessage({ code: "P0001", message: "This invite is no longer valid" })).toBe("This invite is no longer valid");
    expect(rpcErrorMessage({ code: "P0001", message: "Sign in with the invited email address" })).toBe("Sign in with the invited email address");
    expect(rpcErrorMessage({ code: "CS005", message: "Outside our service area" })).toBe("Outside our service area");
  });
  it("hides everything else behind the fallback", () => {
    expect(rpcErrorMessage({ code: "23505", message: 'duplicate key value violates unique constraint "x"' }, "Nope")).toBe("Nope");
    expect(rpcErrorMessage({ code: "42501", message: "permission denied for table profiles" })).toMatch(/don't have access/);
    expect(rpcErrorMessage(new TypeError("Failed to fetch"))).toBe(OFFLINE_MESSAGE);
    expect(rpcErrorMessage({ message: "TypeError: fetch failed" })).toBe(OFFLINE_MESSAGE);
  });
});

describe("safeNext / afterAuthPath", () => {
  it("accepts invite links and role-area paths only", () => {
    expect(safeNext(`/invite/${TOKEN}`)).toBe(`/invite/${TOKEN}`);
    expect(safeNext(`/invite/${TOKEN.toUpperCase()}?confirmed=1`)).toBe(`/invite/${TOKEN}`);
    expect(safeNext("/customer/jobs/abc-123")).toBe("/customer/jobs/abc-123");
    expect(safeNext("/owner")).toBe("/owner");
  });
  it("rejects anything that could leave the app", () => {
    for (const bad of [null, "", "https://evil.example", "//evil.example", "/\\evil.example", "/login", "/invite/not-a-uuid", "/customerx", "/customer/../../x", "/owner?x=//evil", "javascript:alert(1)", "/crew/ jobs"])
      expect(safeNext(bad)).toBeNull();
  });
  it("extracts invite tokens", () => {
    expect(inviteTokenFromPath(`/invite/${TOKEN}`)).toBe(TOKEN);
    expect(inviteTokenFromPath(`/invite/${TOKEN}/`)).toBe(TOKEN);
    expect(inviteTokenFromPath(`/invite/${TOKEN}/extra`)).toBeNull();
    expect(inviteTokenFromPath("/invite/")).toBeNull();
    expect(inviteTokenFromPath(null)).toBeNull();
  });
  it("routes a fresh login to the right place", () => {
    expect(afterAuthPath("customer", null)).toBe("/customer");
    expect(afterAuthPath("crew", null)).toBe("/crew");
    expect(afterAuthPath("owner", "https://evil.example")).toBe("/owner");
    expect(afterAuthPath("customer", `/invite/${TOKEN}`)).toBe(`/invite/${TOKEN}`);
    expect(afterAuthPath("customer", "/customer/jobs/1")).toBe("/customer/jobs/1");
    // A page in someone else's area is ignored rather than bounced through a second redirect.
    expect(afterAuthPath("customer", "/owner/crew")).toBe("/customer");
    expect(afterAuthPath("crew", "/customer")).toBe("/crew");
    expect(afterAuthPath(null, null)).toBe("/customer");
  });
});

describe("guardDecision", () => {
  const base = { loading: false, signedIn: true, role: "customer" as const, required: "customer" as const, live: true };
  it("waits while auth or the profile is loading", () => {
    expect(guardDecision({ ...base, loading: true })).toEqual({ kind: "wait" });
    expect(guardDecision({ ...base, loading: true, signedIn: false })).toEqual({ kind: "wait" });
    expect(guardDecision({ ...base, role: null })).toEqual({ kind: "wait" });
  });
  it("allows the matching role", () => {
    expect(guardDecision(base)).toEqual({ kind: "allow" });
    expect(guardDecision({ ...base, role: "owner", required: "owner", live: false })).toEqual({ kind: "allow" });
  });
  it("sends signed-out visitors to /login in live mode and / in demo mode", () => {
    expect(guardDecision({ ...base, signedIn: false, role: null })).toEqual({ kind: "redirect", to: "/login" });
    expect(guardDecision({ ...base, signedIn: false, role: null, live: false })).toEqual({ kind: "redirect", to: "/" });
    expect(guardDecision({ ...base, signedIn: false, role: null, live: false, path: "/customer/jobs/1" })).toEqual({ kind: "redirect", to: "/" });
  });
  it("remembers a deep link through the live login", () => {
    expect(guardDecision({ ...base, signedIn: false, role: null, path: "/customer/jobs/1" })).toEqual({
      kind: "redirect",
      to: "/login?next=%2Fcustomer%2Fjobs%2F1",
    });
    expect(guardDecision({ ...base, signedIn: false, role: null, path: "/customer" })).toEqual({ kind: "redirect", to: "/login" });
  });
  it("sends every wrong role to its own home", () => {
    const roles = ["customer", "crew", "owner"] as const;
    for (const role of roles)
      for (const required of roles)
        for (const live of [true, false]) {
          const d = guardDecision({ loading: false, signedIn: true, role, required, live });
          expect(d).toEqual(role === required ? { kind: "allow" } : { kind: "redirect", to: homeFor(role) });
        }
  });
  it("a deactivated crew member still reaches the crew area", () => {
    expect(guardDecision({ ...base, role: "crew", required: "crew" })).toEqual({ kind: "allow" });
  });
});

describe("isCrewPaused", () => {
  it("is true only for crew with crew_active === false", () => {
    expect(isCrewPaused({ role: "crew", crew_active: false })).toBe(true);
    expect(isCrewPaused({ role: "crew", crew_active: true })).toBe(false);
    expect(isCrewPaused({ role: "crew" })).toBe(false); // column not migrated yet
    expect(isCrewPaused({ role: "customer", crew_active: false })).toBe(false);
    expect(isCrewPaused(null)).toBe(false);
  });
});

describe("inviteView", () => {
  const invite = { valid: true };
  it("asks signed-out visitors to sign up or log in", () => {
    expect(inviteView({ ...invite, emailMatches: null, sessionEmail: null, role: null })).toBe("signed_out");
    expect(inviteView({ valid: false, emailMatches: null, sessionEmail: null, role: null })).toBe("invalid");
  });
  it("lets the invited customer join when the database says the address matches", () => {
    expect(inviteView({ ...invite, emailMatches: true, sessionEmail: "Pat@Example.com", role: "customer" })).toBe("ready");
  });
  it("blocks other accounts", () => {
    expect(inviteView({ ...invite, emailMatches: false, sessionEmail: "sam@example.com", role: "customer" })).toBe("wrong_email");
    expect(inviteView({ ...invite, emailMatches: null, sessionEmail: "sam@example.com", role: "customer" })).toBe("wrong_email");
    expect(inviteView({ ...invite, emailMatches: true, sessionEmail: "pat@example.com", role: "owner" })).toBe("not_eligible");
    expect(inviteView({ ...invite, emailMatches: true, sessionEmail: "pat@example.com", role: "crew" })).toBe("already_crew");
    expect(inviteView({ valid: false, emailMatches: null, sessionEmail: "pat@example.com", role: "customer" })).toBe("invalid");
  });
});

describe("emailHint and fitsEmailHint", () => {
  it("matches the database hint", () => {
    expect(emailHint("Pat@Example.com")).toBe("p•••@example.com");
    expect(emailHint("x@y.co")).toBe("x•••@y.co");
    expect(emailHint("@nobody")).toBeNull();
    expect(emailHint(null)).toBeNull();
  });
  it("accepts only an address that fits the hint", () => {
    expect(fitsEmailHint(" PAT@example.com ", "p•••@example.com")).toBe(true);
    expect(fitsEmailHint("sam@example.com", "p•••@example.com")).toBe(false);
    expect(fitsEmailHint("pat@other.com", "p•••@example.com")).toBe(false);
    expect(fitsEmailHint("anything@x.com", null)).toBe(true);
  });
});

describe("parseInviteInfo", () => {
  it("reads the 1.9.0 answer", () => {
    expect(
      parseInviteInfo({ valid: true, first_name: "Pat", email_hint: "p•••@example.com", email_matches: null, email: null }, null),
    ).toEqual({ valid: true, first_name: "Pat", email_hint: "p•••@example.com", email_matches: null, email: null });
    expect(
      parseInviteInfo({ valid: true, first_name: "Pat", email_hint: "p•••@example.com", email_matches: true, email: "pat@example.com" }, "pat@example.com"),
    ).toMatchObject({ email_matches: true, email: "pat@example.com" });
  });
  it("never keeps an address the database didn't match", () => {
    expect(parseInviteInfo({ valid: true, email_hint: "p•••@example.com", email_matches: false, email: "pat@example.com" }, "sam@example.com").email).toBeNull();
  });
  it("still reads the older answer, trimming it the same way", () => {
    const old = { valid: true, email: "pat@example.com", full_name: "Pat Q Invitee" };
    expect(parseInviteInfo(old, null)).toEqual({ valid: true, first_name: "Pat", email_hint: "p•••@example.com", email_matches: null, email: null });
    expect(parseInviteInfo(old, "PAT@example.com")).toMatchObject({ email_matches: true, email: "pat@example.com" });
    expect(parseInviteInfo(old, "sam@example.com")).toMatchObject({ email_matches: false, email: null });
  });
  it("treats junk and dead invites as invalid", () => {
    expect(parseInviteInfo(null, null).valid).toBe(false);
    expect(parseInviteInfo({ valid: false, email_hint: null, email_matches: null }, "pat@example.com")).toMatchObject({ valid: false, email: null });
    expect(parseInviteInfo({ valid: true, email: null, full_name: null }, null).valid).toBe(false);
  });
});

describe("email confirmed while another account is signed in", () => {
  const now = new Date("2026-12-03T18:00:00Z");
  const base = { confirmedParam: true, sessionEmail: "Owner@Example.com", sessionConfirmedAt: "2026-11-01T00:00:00Z", pendingEmail: null, now };
  it("says nothing without the confirmation flag or without a session", () => {
    expect(confirmedView({ ...base, confirmedParam: false })).toEqual({ kind: "none" });
    expect(confirmedView({ ...base, sessionEmail: null })).toEqual({ kind: "none" });
  });
  it("names both accounts when this device signed up a different email", () => {
    expect(confirmedView({ ...base, pendingEmail: " New@Example.com " })).toEqual({ kind: "other_account", signedInAs: "owner@example.com", confirmed: "new@example.com" });
  });
  it("carries on when the signed-in account is the one that signed up here", () => {
    expect(confirmedView({ ...base, pendingEmail: "owner@example.com" })).toEqual({ kind: "none" });
  });
  it("without a sign-up on this device, an account confirmed long ago is a different account", () => {
    expect(confirmedView(base)).toEqual({ kind: "other_account", signedInAs: "owner@example.com", confirmed: null });
    expect(confirmedView({ ...base, sessionConfirmedAt: null })).toEqual({ kind: "other_account", signedInAs: "owner@example.com", confirmed: null });
    expect(confirmedView({ ...base, sessionConfirmedAt: "garbage" }).kind).toBe("other_account");
  });
  it("an account confirmed in the last few minutes is the one the link was for", () => {
    expect(confirmedView({ ...base, sessionConfirmedAt: "2026-12-03T17:58:00Z" })).toEqual({ kind: "none" });
    expect(confirmedView({ ...base, sessionConfirmedAt: new Date(now.getTime() - JUST_CONFIRMED_MS).toISOString() }).kind).toBe("other_account");
    // A clock that says the confirmation is in the future proves nothing.
    expect(confirmedView({ ...base, sessionConfirmedAt: "2026-12-03T19:00:00Z" }).kind).toBe("other_account");
  });
});
