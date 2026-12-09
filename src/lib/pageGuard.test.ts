import { describe, expect, it } from "vitest";
import { areaOf, authStorageKey, hasSessionCookie, pageGuard, roleFromCookie, ROLE_COOKIE } from "./pageGuard";
import { roleCookieValue } from "./roleCookie";

const URL_ = "https://abcdefgh.supabase.co";
const KEY = "sb-abcdefgh-auth-token";
const session = JSON.stringify({ access_token: "a", refresh_token: "r", user: { user_metadata: { full_name: "José Ñoño" } } });
const b64url = (s: string) => Buffer.from(s, "utf8").toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const jar = (c: Record<string, string>) => (name: string) => c[name];

describe("authStorageKey", () => {
  it("uses the project ref like supabase-js", () => {
    expect(authStorageKey(URL_)).toBe(KEY);
    expect(authStorageKey(undefined)).toBeNull();
    expect(authStorageKey("not a url")).toBeNull();
  });
});

describe("hasSessionCookie", () => {
  it("reads plain, base64 and chunked cookies", () => {
    expect(hasSessionCookie(jar({ [KEY]: session }), KEY)).toBe(true);
    const enc = "base64-" + b64url(session);
    expect(hasSessionCookie(jar({ [KEY]: enc }), KEY)).toBe(true);
    const mid = Math.floor(enc.length / 2);
    expect(hasSessionCookie(jar({ [`${KEY}.0`]: enc.slice(0, mid), [`${KEY}.1`]: enc.slice(mid) }), KEY)).toBe(true);
  });
  it("is false for no cookie, junk, or a session without a refresh token", () => {
    expect(hasSessionCookie(jar({}), KEY)).toBe(false);
    expect(hasSessionCookie(jar({ [KEY]: "base64-%%%" }), KEY)).toBe(false);
    expect(hasSessionCookie(jar({ [KEY]: "{" }), KEY)).toBe(false);
    expect(hasSessionCookie(jar({ [KEY]: JSON.stringify({ access_token: "a" }) }), KEY)).toBe(false);
    expect(hasSessionCookie(jar({ "sb-other-auth-token": session }), KEY)).toBe(false);
  });
});

describe("areaOf and roleFromCookie", () => {
  it("knows the three role areas only", () => {
    expect(areaOf("/owner")).toBe("owner");
    expect(areaOf("/crew/job/1")).toBe("crew");
    expect(areaOf("/customer/")).toBe("customer");
    expect(areaOf("/owners")).toBeNull();
    expect(areaOf("/login")).toBeNull();
  });
  it("accepts only real roles", () => {
    expect(roleFromCookie("crew")).toBe("crew");
    expect(roleFromCookie("admin")).toBeNull();
    expect(roleFromCookie(undefined)).toBeNull();
  });
});

describe("pageGuard", () => {
  const signedIn = (role?: string) => jar({ [KEY]: session, ...(role ? { [ROLE_COOKIE]: role } : {}) });
  it("sends signed-out visitors to log in (live) or home (demo), keeping where they were going", () => {
    expect(pageGuard({ path: "/owner", get: jar({}), supabaseUrl: URL_, live: true })).toBe("/login");
    expect(pageGuard({ path: "/crew/job/1", get: jar({}), supabaseUrl: URL_, live: true })).toBe("/login?next=%2Fcrew%2Fjob%2F1");
    expect(pageGuard({ path: "/owner", get: jar({}), supabaseUrl: URL_, live: false })).toBe("/");
  });
  it("sends a wrong role to its own home and lets the right role in", () => {
    expect(pageGuard({ path: "/owner", get: signedIn("customer"), supabaseUrl: URL_, live: true })).toBe("/customer");
    expect(pageGuard({ path: "/owner", get: signedIn("owner"), supabaseUrl: URL_, live: true })).toBeNull();
  });
  it("lets the page decide when it can't tell", () => {
    expect(pageGuard({ path: "/owner", get: signedIn(), supabaseUrl: URL_, live: true })).toBeNull();
    expect(pageGuard({ path: "/owner", get: signedIn("admin"), supabaseUrl: URL_, live: true })).toBeNull();
    expect(pageGuard({ path: "/owner", get: jar({}), supabaseUrl: undefined, live: true })).toBeNull();
    expect(pageGuard({ path: "/help", get: jar({}), supabaseUrl: URL_, live: true })).toBeNull();
  });
  it("ignores a stale role cookie once signed out", () => {
    expect(pageGuard({ path: "/customer", get: jar({ [ROLE_COOKIE]: "owner" }), supabaseUrl: URL_, live: true })).toBe("/login");
  });
});

describe("roleCookieValue", () => {
  it("writes and clears the hint", () => {
    expect(roleCookieValue("crew", true)).toBe("ss_role=crew; Max-Age=2592000; Path=/; SameSite=Lax; Secure");
    expect(roleCookieValue(null, false)).toBe("ss_role=; Max-Age=0; Path=/; SameSite=Lax");
  });
});
