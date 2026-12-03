import { escapeHtml, singleLine } from "@/lib/notify/email";
import { isUuid } from "@/lib/authLogic";

export const INVITE_SUBJECT = "You're invited to join the BrightClean crew on ClearSweep";
export const INVITE_BUTTON = "Join the crew";

/**
 * The origin invite links are built on: `appUrl` (APP_URL) when it is a plain https origin (http is
 * accepted for localhost only), else null. A value with a path, query, username or anything else
 * that could send a reader somewhere unexpected is refused.
 */
export function inviteOrigin(appUrl: string | null | undefined): string | null {
  if (!appUrl) return null;
  let url: URL;
  try {
    url = new URL(appUrl);
  } catch {
    return null;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
  if (url.username || url.password || url.search || url.hash || (url.pathname !== "/" && url.pathname !== "")) return null;
  return url.origin;
}

/** `<origin>/invite/<token>`, or null unless the origin is the app's own and the token is a UUID. */
export function inviteLink(appUrl: string | null | undefined, token: unknown): string | null {
  const origin = inviteOrigin(appUrl);
  if (!origin || typeof token !== "string" || !isUuid(token)) return null;
  const link = `${origin}/invite/${token.toLowerCase()}`;
  // Belt and braces: the finished link must still parse to the same host and to exactly this path.
  const parsed = new URL(link);
  return parsed.origin === origin && parsed.pathname === `/invite/${token.toLowerCase()}` ? link : null;
}

const FONT = "font-family:Arial,Helvetica,sans-serif;";

function expiryLine(expiresAt: string | null | undefined, now: Date): string {
  const t = expiresAt ? new Date(expiresAt).getTime() : NaN;
  if (!Number.isFinite(t)) return "This invite expires after 14 days.";
  const days = Math.ceil((t - now.getTime()) / 86_400_000);
  if (days <= 1) return "This invite expires within a day.";
  return `This invite expires in ${days} days.`;
}

export interface InviteEmailInput {
  /** Absolute invite link (from `inviteLink`). */
  link: string;
  /** The address the invite was made for: they must sign up with it. */
  email: string;
  /** The cleaner's name as the owner typed it, if any. */
  fullName?: string | null;
  expiresAt?: string | null;
  now?: Date;
}

/**
 * The crew invite email, in the same shape as the account emails in supabase/email-templates
 * (tables, inline styles, no images), with a plain-text alternative. Every value is escaped.
 */
export function renderInviteEmail({ link, email, fullName, expiresAt, now = new Date() }: InviteEmailInput): { subject: string; html: string; text: string } {
  const first = singleLine(fullName ?? "", 80).split(" ")[0] ?? "";
  const greeting = first ? `Hi ${first},` : "Hi,";
  const expires = expiryLine(expiresAt, now);
  const href = escapeHtml(link);
  const address = escapeHtml(singleLine(email, 254));

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>Join the BrightClean crew</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f5f7;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:#f4f5f7;">BrightClean invited you to join the crew on ClearSweep.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f4f5f7;">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;">
<tr><td style="background-color:#eb1700;border-radius:20px 20px 0 0;padding:28px 32px 26px 32px;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
<td style="background-color:#ffffff;border-radius:10px;width:36px;height:36px;text-align:center;vertical-align:middle;${FONT}font-size:20px;line-height:36px;color:#eb1700;">&#10022;</td>
<td style="padding-left:10px;${FONT}">
<div style="font-size:18px;line-height:20px;font-weight:bold;color:#ffffff;letter-spacing:-0.2px;">ClearSweep</div>
<div style="font-size:10px;line-height:14px;font-weight:bold;color:#ffd9d3;letter-spacing:1px;">BY BRIGHTCLEAN</div>
</td></tr></table>
<div style="padding-top:22px;${FONT}font-size:26px;line-height:32px;font-weight:bold;color:#ffffff;letter-spacing:-0.4px;">Join the BrightClean crew</div>
</td></tr>
<tr><td style="background-color:#ffffff;border-radius:0 0 20px 20px;padding:28px 32px 32px 32px;${FONT}font-size:16px;line-height:24px;color:#1d1f24;">
<p style="margin:0 0 14px 0;">${escapeHtml(greeting)}</p><p style="margin:0 0 14px 0;">BrightClean invited you to clean with ClearSweep: see open jobs near you, claim the ones you want and get paid through BrightClean.</p><p style="margin:0;">Tap the button and set up your account with <strong>${address}</strong>. The invite only works with that email address.</p>
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:24px 0 24px 0;"><tr>
<td align="center" style="background-color:#eb1700;border-radius:999px;">
<a href="${href}" style="display:inline-block;padding:14px 32px;${FONT}font-size:16px;line-height:20px;font-weight:bold;color:#ffffff;text-decoration:none;">${INVITE_BUTTON}</a>
</td></tr></table>
<p style="margin:0;font-size:14px;line-height:22px;color:#4b5563;">${escapeHtml(expires)} If you weren't expecting it, you can ignore this email and nothing will happen.</p>
<p style="margin:20px 0 0 0;font-size:13px;line-height:20px;color:#6b7280;">Button not working? Copy this link into your browser:<br><a href="${href}" style="color:#c41300;word-break:break-all;">${href}</a></p>
</td></tr>
<tr><td align="center" style="padding:20px 24px 0 24px;${FONT}font-size:12px;line-height:18px;color:#8a8f98;">
ClearSweep by BrightClean &middot; Photo-verified home cleaning<br>
You received this because BrightClean invited this address to its crew.
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;

  const text = [
    "Join the BrightClean crew",
    "",
    greeting,
    "",
    "BrightClean invited you to clean with ClearSweep: see open jobs near you, claim the ones you want and get paid through BrightClean.",
    "",
    `Set up your account with ${singleLine(email, 254)}. The invite only works with that email address.`,
    "",
    `${INVITE_BUTTON}: ${link}`,
    "",
    `${expires} If you weren't expecting it, you can ignore this email and nothing will happen.`,
    "",
    "--",
    "ClearSweep by BrightClean",
  ].join("\n");

  return { subject: INVITE_SUBJECT, html, text };
}
