import { describe, expect, it } from "vitest";
import { BRAND_RED, EMAIL_FOOTER, emailLink, escapeHtml, renderEmail, singleLine } from "./email";

describe("escapeHtml", () => {
  it("escapes the five significant characters", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe("&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
    expect(escapeHtml("&amp;")).toBe("&amp;amp;");
  });
});

describe("singleLine", () => {
  it("flattens line breaks and control characters, and truncates", () => {
    expect(singleLine("Hello\r\nBcc: someone@example.com", 200)).toBe("Hello Bcc: someone@example.com");
    expect(singleLine("a b\u0000c\td", 200)).toBe("a b c d");
    expect(singleLine("x".repeat(50), 10)).toBe("xxxxxxxxx…");
  });
});

describe("emailLink", () => {
  it("joins the site and an in-app path", () => {
    expect(emailLink("https://app.example.com/", "/customer/jobs/1")).toBe("https://app.example.com/customer/jobs/1");
    expect(emailLink("https://app.example.com", "/owner/jobs?job=1")).toBe("https://app.example.com/owner/jobs?job=1");
  });
  it("refuses anything that could leave the site", () => {
    expect(emailLink("https://app.example.com", "//evil.example")).toBe("https://app.example.com/");
    expect(emailLink("https://app.example.com", "https://evil.example")).toBe("https://app.example.com/");
    expect(emailLink("https://app.example.com", "")).toBe("https://app.example.com/");
  });
});

describe("renderEmail", () => {
  const mail = renderEmail({
    title: "Your clean is ready to review",
    body: "Jordan finished at 2:15 PM.\nTake a look at the photos.\n\nWe'll approve it automatically at 6:15 PM ET.",
    url: "https://app.example.com/customer/jobs/abc",
    buttonLabel: "View in ClearSweep",
  });

  it("returns subject, html and text", () => {
    expect(mail.subject).toBe("Your clean is ready to review");
    expect(mail.html.startsWith("<!doctype html>")).toBe(true);
    expect(mail.text).toContain("Jordan finished at 2:15 PM.");
    expect(mail.text).toContain("View in ClearSweep: https://app.example.com/customer/jobs/abc");
  });
  it("is one brand-red button, mobile viewport, inline styles, with the footer in both parts", () => {
    expect(mail.html.match(/<a /g)).toHaveLength(1);
    expect(mail.html).toContain('href="https://app.example.com/customer/jobs/abc"');
    expect(mail.html).toContain(BRAND_RED);
    expect(mail.html).toContain("width=device-width");
    expect(mail.html).toContain("max-width:480px");
    expect(mail.html).not.toMatch(/<style|<script|<img|<link/i);
    expect(mail.html).toContain(escapeHtml(EMAIL_FOOTER));
    expect(mail.text).toContain(EMAIL_FOOTER);
    expect(EMAIL_FOOTER).toBe("You're receiving this because you have a ClearSweep booking. Turn off emails in your account menu.");
  });
  it("keeps paragraphs and line breaks", () => {
    expect(mail.html.match(/<p /g)).toHaveLength(2);
    expect(mail.html).toContain("Jordan finished at 2:15 PM.<br>Take a look at the photos.");
  });
  it("escapes every dynamic value", () => {
    const evil = renderEmail({
      title: `<script>alert("t")</script>`,
      body: `<img src=x onerror=alert(1)> & "quotes" 'single'\n</td><b>bold</b>`,
      url: `https://app.example.com/x?a=1&b="><script>alert(2)</script>`,
      buttonLabel: `<b>Go</b>`,
    });
    expect(evil.html).not.toMatch(/<script|<img|<b>|onerror=alert\(1\)>/);
    expect(evil.html).toContain("&lt;script&gt;alert(&quot;t&quot;)&lt;/script&gt;");
    expect(evil.html).toContain("&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quotes&quot; &#39;single&#39;");
    expect(evil.html).toContain('href="https://app.example.com/x?a=1&amp;b=&quot;&gt;&lt;script&gt;alert(2)&lt;/script&gt;"');
    expect(evil.html).toContain("&lt;b&gt;Go&lt;/b&gt;");
    expect(evil.html.match(/<a /g)).toHaveLength(1);
  });
  it("can't be used to inject mail headers through the subject", () => {
    const m = renderEmail({ title: "Hi\r\nBcc: x@example.com", body: "b", url: "https://a.example/" });
    expect(m.subject).toBe("Hi Bcc: x@example.com");
    expect(m.subject).not.toMatch(/[\r\n]/);
  });
  it("has sensible fallbacks", () => {
    const m = renderEmail({ title: "  ", body: "", url: "https://a.example/" });
    expect(m.subject).toBe("ClearSweep update");
    expect(m.html).toContain("Open ClearSweep");
    expect(m.text).not.toMatch(/\n{3,}/);
  });
});
