import { createTransport } from "nodemailer";
import { sendEmail as sendWithResend } from "@/lib/notify/resend";
import { serverEnv } from "./env";

type Env = Record<string, string | undefined>;

export interface MailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export type MailConfig =
  | { kind: "smtp"; host: string; port: number; user: string; pass: string; from: string }
  | { kind: "resend"; apiKey: string; from: string };

/** `sent: false` always carries a short reason that is safe to log: never an address, a body or a key. */
export type MailResult = { sent: true; via: MailConfig["kind"] } | { sent: false; reason: string };

export const SMTP_TIMEOUT_MS = 8000;

/**
 * Which mail service is set up, if any. SMTP wins when all five of SMTP_HOST, SMTP_PORT, SMTP_USER,
 * SMTP_PASS and EMAIL_FROM are set; otherwise Resend when RESEND_API_KEY is set together with a
 * sender (EMAIL_FROM, or the NOTIFY_FROM_EMAIL the notification emails already use). Every value is
 * read through `serverEnv`, so a pasted trailing newline can never end up in a header.
 */
export function mailConfig(env: Env = process.env): MailConfig | null {
  const from = serverEnv("EMAIL_FROM", env);
  const host = serverEnv("SMTP_HOST", env);
  const port = Number(serverEnv("SMTP_PORT", env));
  const user = serverEnv("SMTP_USER", env);
  const pass = serverEnv("SMTP_PASS", env);
  if (host && user && pass && from && Number.isInteger(port) && port > 0 && port < 65536) return { kind: "smtp", host, port, user, pass, from };
  const apiKey = serverEnv("RESEND_API_KEY", env);
  const resendFrom = from ?? serverEnv("NOTIFY_FROM_EMAIL", env);
  if (apiKey && resendFrom) return { kind: "resend", apiKey, from: resendFrom };
  return null;
}

/** The part of nodemailer this module uses (tests pass a stand-in). */
export interface SmtpTransport {
  sendMail(message: {
    from: string;
    to: string;
    subject: string;
    html: string;
    text: string;
    disableFileAccess: true;
    disableUrlAccess: true;
  }): Promise<unknown>;
  close?: () => void;
}
export type SmtpFactory = (config: Extract<MailConfig, { kind: "smtp" }>) => SmtpTransport;

const smtpTransport: SmtpFactory = (c) =>
  createTransport({
    host: c.host,
    port: c.port,
    // 465 is TLS from the first byte; every other port must upgrade with STARTTLS before the password is sent.
    secure: c.port === 465,
    requireTLS: c.port !== 465,
    auth: { user: c.user, pass: c.pass },
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
  });

/** A short, loggable reason for an SMTP failure: nodemailer's error code, never its message. */
function smtpReason(e: unknown): string {
  const code = e && typeof e === "object" ? (e as { code?: unknown }).code : null;
  return typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? `smtp_${code.toLowerCase()}` : "smtp_failed";
}

/**
 * Sends one email with whichever service is configured. Resolves (never rejects). With neither
 * service set up the answer is `{sent: false, reason: "not_configured"}` and nothing is attempted.
 * Nothing here logs: callers log `reason` at most.
 */
export async function sendMail(
  message: MailMessage,
  env: Env = process.env,
  deps: { smtp?: SmtpFactory; resend?: typeof sendWithResend } = {},
): Promise<MailResult> {
  const config = mailConfig(env);
  if (!config) return { sent: false, reason: "not_configured" };
  if (config.kind === "smtp") {
    let transport: SmtpTransport | null = null;
    try {
      transport = (deps.smtp ?? smtpTransport)(config);
      await transport.sendMail({
        from: config.from,
        to: message.to,
        subject: message.subject,
        html: message.html,
        text: message.text,
        // The message is built from strings only: nothing may be read from disk or fetched from a URL.
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      return { sent: true, via: "smtp" };
    } catch (e) {
      return { sent: false, reason: smtpReason(e) };
    } finally {
      try {
        transport?.close?.();
      } catch {
        // Closing an already-closed connection is not a failure to send.
      }
    }
  }
  const result = await (deps.resend ?? sendWithResend)({
    apiKey: config.apiKey,
    from: config.from,
    to: message.to,
    email: { subject: message.subject, html: message.html, text: message.text },
  });
  return result.ok ? { sent: true, via: "resend" } : { sent: false, reason: `resend_${result.reason}` };
}
