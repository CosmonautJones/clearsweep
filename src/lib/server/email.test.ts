import { describe, expect, it, vi } from "vitest";
import { mailConfig, sendMail, type SmtpFactory } from "./email";

const SMTP = { SMTP_HOST: "smtp.example.com", SMTP_PORT: "587", SMTP_USER: "user", SMTP_PASS: "pass\n", EMAIL_FROM: "ClearSweep <crew@example.com>" };
const MESSAGE = { to: "cleaner@example.com", subject: "Hello", html: "<p>Hi</p>", text: "Hi" };

describe("mailConfig", () => {
  it("is off with nothing set, or with an incomplete SMTP block and no Resend key", () => {
    expect(mailConfig({})).toBeNull();
    for (const missing of Object.keys(SMTP)) expect(mailConfig({ ...SMTP, [missing]: " " })).toBeNull();
    expect(mailConfig({ ...SMTP, SMTP_PORT: "smtp" })).toBeNull();
    expect(mailConfig({ ...SMTP, SMTP_PORT: "70000" })).toBeNull();
    expect(mailConfig({ RESEND_API_KEY: "re_x" })).toBeNull(); // no sender
  });
  it("prefers SMTP when all five settings are present, trimmed", () => {
    expect(mailConfig({ ...SMTP, RESEND_API_KEY: "re_x" })).toEqual({
      kind: "smtp",
      host: "smtp.example.com",
      port: 587,
      user: "user",
      pass: "pass",
      from: "ClearSweep <crew@example.com>",
    });
  });
  it("uses Resend with EMAIL_FROM, or the notification sender", () => {
    expect(mailConfig({ RESEND_API_KEY: " re_x ", EMAIL_FROM: "a@example.com" })).toEqual({ kind: "resend", apiKey: "re_x", from: "a@example.com" });
    expect(mailConfig({ RESEND_API_KEY: "re_x", NOTIFY_FROM_EMAIL: "n@example.com" })).toEqual({ kind: "resend", apiKey: "re_x", from: "n@example.com" });
    expect(mailConfig({ ...SMTP, SMTP_PASS: "", RESEND_API_KEY: "re_x" })?.kind).toBe("resend");
  });
});

describe("sendMail", () => {
  it("does nothing and says so when no service is configured", async () => {
    const smtp = vi.fn();
    const resend = vi.fn();
    expect(await sendMail(MESSAGE, {}, { smtp, resend })).toEqual({ sent: false, reason: "not_configured" });
    expect(smtp).not.toHaveBeenCalled();
    expect(resend).not.toHaveBeenCalled();
  });
  it("sends through SMTP with file and URL access switched off, then closes the connection", async () => {
    const sendMailSpy = vi.fn().mockResolvedValue({});
    const close = vi.fn();
    const smtp: SmtpFactory = vi.fn(() => ({ sendMail: sendMailSpy, close }));
    expect(await sendMail(MESSAGE, SMTP, { smtp })).toEqual({ sent: true, via: "smtp" });
    expect(smtp).toHaveBeenCalledWith(expect.objectContaining({ host: "smtp.example.com", port: 587, pass: "pass" }));
    expect(sendMailSpy).toHaveBeenCalledWith({ from: SMTP.EMAIL_FROM, ...MESSAGE, disableFileAccess: true, disableUrlAccess: true });
    expect(close).toHaveBeenCalledTimes(1);
  });
  it("reports an SMTP failure by its code only, never the server's words", async () => {
    const boom = Object.assign(new Error("535 password pass rejected for user"), { code: "EAUTH" });
    const smtp: SmtpFactory = () => ({ sendMail: () => Promise.reject(boom) });
    expect(await sendMail(MESSAGE, SMTP, { smtp })).toEqual({ sent: false, reason: "smtp_eauth" });
    const odd: SmtpFactory = () => ({ sendMail: () => Promise.reject(new Error("secret detail")) });
    expect(await sendMail(MESSAGE, SMTP, { smtp: odd })).toEqual({ sent: false, reason: "smtp_failed" });
    const thrower: SmtpFactory = () => {
      throw new Error("bad options");
    };
    expect(await sendMail(MESSAGE, SMTP, { smtp: thrower })).toEqual({ sent: false, reason: "smtp_failed" });
  });
  it("sends through Resend with the existing helper", async () => {
    const resend = vi.fn().mockResolvedValue({ ok: true });
    const env = { RESEND_API_KEY: "re_x", EMAIL_FROM: "a@example.com" };
    expect(await sendMail(MESSAGE, env, { resend })).toEqual({ sent: true, via: "resend" });
    expect(resend).toHaveBeenCalledWith({ apiKey: "re_x", from: "a@example.com", to: MESSAGE.to, email: { subject: "Hello", html: "<p>Hi</p>", text: "Hi" } });
    resend.mockResolvedValue({ ok: false, reason: "422" });
    expect(await sendMail(MESSAGE, env, { resend })).toEqual({ sent: false, reason: "resend_422" });
  });
});
