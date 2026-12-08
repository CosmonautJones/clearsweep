import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { INVITE_BUTTON, INVITE_SUBJECT, inviteLink, inviteOrigin, renderInviteEmail } from "./inviteEmail";

const TOKEN = "3f0c2a52-7b1e-4c6d-9a53-0d6f4f1f2a10";
const LINK = `https://clearsweep.example/invite/${TOKEN}`;
/** The values the checked-in preview (supabase/email-templates/crew-invite.html) is rendered with. */
const SAMPLE = { link: LINK, email: "cleaner@example.com", fullName: "Casey Tester", expiresAt: "2026-12-17T12:00:00Z", now: new Date("2026-12-03T12:00:00Z") };

describe("inviteOrigin / inviteLink", () => {
  it("accepts the app's own https origin, with or without a trailing slash", () => {
    expect(inviteOrigin("https://clearsweep.example")).toBe("https://clearsweep.example");
    expect(inviteOrigin("https://clearsweep.example/")).toBe("https://clearsweep.example");
    expect(inviteOrigin("http://localhost:3000")).toBe("http://localhost:3000");
    expect(inviteLink("https://clearsweep.example/", TOKEN.toUpperCase())).toBe(LINK);
  });
  it("refuses anything that is not a plain origin", () => {
    for (const bad of [null, undefined, "", "clearsweep.example", "http://clearsweep.example", "javascript:alert(1)", "https://user:pw@clearsweep.example", "https://clearsweep.example/path", "https://clearsweep.example/?next=https://evil.example", "https://clearsweep.example/#x", "ftp://clearsweep.example"])
      expect(inviteOrigin(bad)).toBeNull();
  });
  it("only ever builds /invite/<uuid> on that origin", () => {
    for (const bad of ["", "not-a-token", `${TOKEN}/../../login`, `${TOKEN}?next=//evil.example`, `${TOKEN}@evil.example`, "//evil.example", 42, null, undefined])
      expect(inviteLink("https://clearsweep.example", bad)).toBeNull();
    expect(inviteLink("https://evil.example/x", TOKEN)).toBeNull();
    expect(inviteLink(null, TOKEN)).toBeNull();
  });
});

describe("renderInviteEmail", () => {
  const mail = renderInviteEmail(SAMPLE);
  it("has the subject, the button to the invite link and a plain-text alternative", () => {
    expect(mail.subject).toBe(INVITE_SUBJECT);
    expect(mail.html).toContain(`<a href="${LINK}"`);
    expect(mail.html).toContain(`>${INVITE_BUTTON}</a>`);
    expect(mail.html).toContain("Hi Casey,");
    expect(mail.html).toContain("<strong>cleaner@example.com</strong>");
    expect(mail.html).toContain("This invite expires in 14 days.");
    expect(mail.text).toContain(`Join the crew: ${LINK}`);
    expect(mail.text).toContain("Hi Casey,");
    expect(mail.text).not.toMatch(/<[a-z]/i);
  });
  it("matches the account emails: tables, inline styles, no images, no scripts, no external assets", () => {
    expect(mail.html.startsWith("<!doctype html>")).toBe(true);
    expect(mail.html).toContain('role="presentation"');
    expect(mail.html).toContain("background-color:#eb1700");
    expect(mail.html).toContain("BY BRIGHTCLEAN");
    expect(mail.html).not.toMatch(/<img|<script|<style|<link|url\(|@import/i);
    // The only links are the invite link (button + fallback).
    const hrefs = [...mail.html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    expect(hrefs).toEqual([LINK, LINK]);
    const confirm = readFileSync(join(process.cwd(), "supabase/email-templates/confirm-signup.html"), "utf8").replace(/\r\n/g, "\n");
    const frame = (html: string) => html.split("\n").filter((l) => l.startsWith("<table") || l.startsWith("<tr><td")).map((l) => l.replace(/font-family:[^;]*;/g, ""));
    expect(frame(mail.html)).toEqual(frame(confirm));
  });
  it("is the checked-in preview, byte for byte", () => {
    expect(readFileSync(join(process.cwd(), "supabase/email-templates/crew-invite.html"), "utf8").replace(/\r\n/g, "\n")).toBe(mail.html);
  });
  it("escapes everything the owner or the database supplies", () => {
    const evil = renderInviteEmail({
      link: `https://clearsweep.example/invite/${TOKEN}?a="><script>x</script>`,
      email: `"><img src=x onerror=alert(1)>@example.com`,
      fullName: `<b>Robert</b>\r\nBcc: other@example.com`,
      expiresAt: "not a date",
    });
    expect(evil.html).not.toMatch(/<script|<img|<b>/);
    expect(evil.html).toContain("Hi &lt;b&gt;Robert&lt;/b&gt;,");
    expect(evil.html).toContain("This invite expires after 14 days.");
    expect(evil.subject).toBe(INVITE_SUBJECT);
    expect(evil.text.split("\n")[2]).toBe("Hi <b>Robert</b>,");
  });
  it("greets plainly without a name and words a short expiry", () => {
    const m = renderInviteEmail({ ...SAMPLE, fullName: " ", expiresAt: "2026-12-04T00:00:00Z" });
    expect(m.html).toContain(">Hi,</p>");
    expect(m.html).toContain("This invite expires within a day.");
  });
});
