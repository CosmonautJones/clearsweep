export const BRAND_RED = "#EB1700";
export const EMAIL_FOOTER =
  "You're receiving this because you have a ClearSweep booking. Turn off emails in your account menu.";

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** One line, no control characters: safe for a Subject header and for preview text. */
export function singleLine(value: string, max: number): string {
  const flat = value.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Absolute link for the email button. Anything that isn't a same-site path falls back to the site root. */
export function emailLink(appUrl: string, path: string): string {
  const base = appUrl.replace(/\/+$/, "");
  return path.startsWith("/") && !path.startsWith("//") ? `${base}${path}` : `${base}/`;
}

export interface EmailInput {
  title: string;
  body: string;
  /** Absolute URL the button opens. */
  url: string;
  buttonLabel?: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

/**
 * Plain, phone-friendly notification email: brand bar, title, body, one button, footer.
 * Inline styles only (mail clients drop <style>); every dynamic value is escaped.
 */
export function renderEmail({ title, body, url, buttonLabel = "Open ClearSweep" }: EmailInput): RenderedEmail {
  const subject = singleLine(title, 120) || "ClearSweep update";
  const cleanBody = body.replace(/\r\n?/g, "\n").trim();
  const paragraphs = cleanBody
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean)
    .map(
      (p) =>
        `<p style="margin:0 0 16px;font-size:16px;line-height:24px;color:#3d4047;">${escapeHtml(p).replace(/\n/g, "<br>")}</p>`,
    )
    .join("");
  const href = escapeHtml(url);
  const label = escapeHtml(singleLine(buttonLabel, 40));
  const font = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#f4f4f5;font-family:${font};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(singleLine(cleanBody, 140))}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f4f5;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:480px;background:#ffffff;border-radius:16px;overflow:hidden;">
<tr><td style="background:${BRAND_RED};padding:16px 24px;font-size:18px;line-height:24px;font-weight:800;color:#ffffff;">ClearSweep</td></tr>
<tr><td style="padding:24px 24px 8px;">
<h1 style="margin:0 0 12px;font-size:20px;line-height:28px;font-weight:800;color:#111214;">${escapeHtml(subject)}</h1>
${paragraphs}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 16px;"><tr>
<td align="center" bgcolor="${BRAND_RED}" style="border-radius:999px;">
<a href="${href}" style="display:inline-block;padding:14px 28px;font-size:16px;line-height:20px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:999px;">${label}</a>
</td></tr></table>
</td></tr>
<tr><td style="padding:16px 24px 24px;border-top:1px solid #e8e8ea;font-size:12px;line-height:18px;color:#767a83;">${escapeHtml(EMAIL_FOOTER)}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [subject, "", cleanBody, "", `${singleLine(buttonLabel, 40)}: ${url}`, "", "--", EMAIL_FOOTER]
    .join("\n")
    .replace(/\n{3,}/g, "\n\n");

  return { subject, html, text };
}
