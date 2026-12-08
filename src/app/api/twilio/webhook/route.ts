import { createClient } from "@supabase/supabase-js";
import { verifyTwilioSignature } from "@/lib/notify/twilioSignature";
import { serverEnv } from "@/lib/server/env";
import { readBody } from "@/lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);
const START_WORDS = new Set(["START", "YES", "UNSTOP"]);
const HELP_WORDS = new Set(["HELP", "INFO"]);

function twiml(message: string | null): Response {
  const safe = message
    ? message.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    : "";
  const body = safe
    ? `<?xml version="1.0" encoding="UTF-8"?><Response><Message>${safe}</Message></Response>`
    : `<?xml version="1.0" encoding="UTF-8"?><Response/>`;
  return new Response(body, {
    status: 200,
    headers: { "Content-Type": "text/xml; charset=utf-8", "Cache-Control": "private, no-store" },
  });
}

/**
 * POST /api/twilio/webhook — inbound SMS handler for STOP / START / HELP.
 * Verifies X-Twilio-Signature against TWILIO_AUTH_TOKEN and updates profiles.sms_opted_out_at
 * immediately via service-role RPC pay_record_sms_opt.
 */
export async function POST(request: Request) {
  const authToken = serverEnv("TWILIO_AUTH_TOKEN");
  const sbUrl = serverEnv("NEXT_PUBLIC_SUPABASE_URL");
  const serviceKey = serverEnv("SUPABASE_SERVICE_ROLE_KEY");
  if (!authToken || !sbUrl || !serviceKey) {
    return new Response("SMS webhook not configured", { status: 503 });
  }

  const raw = await readBody(request, 64 * 1024);
  if (raw === null) return new Response("Payload too large", { status: 413 });
  const params = new URLSearchParams(raw);

  // Use APP_URL when configured so reverse-proxy host rewriting doesn't break Twilio HMAC verification.
  const reqUrl = new URL(request.url);
  const appUrl = serverEnv("APP_URL");
  const verifyUrl = appUrl
    ? `${appUrl.replace(/\/$/, "")}${reqUrl.pathname}${reqUrl.search}`
    : request.url;
  const sig = request.headers.get("x-twilio-signature");
  if (!verifyTwilioSignature(verifyUrl, params, sig, authToken)) {
    return new Response("Invalid signature", { status: 403 });
  }

  const from = (params.get("From") ?? "").trim();
  const body = (params.get("Body") ?? "").trim().toUpperCase();
  const word = body.split(/\s+/)[0] ?? "";

  if (STOP_WORDS.has(word)) {
    const sb = createClient(sbUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    await sb.rpc("pay_record_sms_opt", { p_phone: from, p_opted_out: true });
    return twiml("ClearSweep by BrightClean: You have been unsubscribed from text alerts. Reply START to opt back in.");
  }
  if (START_WORDS.has(word)) {
    const sb = createClient(sbUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
    await sb.rpc("pay_record_sms_opt", { p_phone: from, p_opted_out: false });
    return twiml("ClearSweep by BrightClean: Text alerts are back on for your visit reminders and cleaner arrival updates. Reply STOP to opt out.");
  }
  if (HELP_WORDS.has(word)) {
    return twiml("ClearSweep by BrightClean: Visit reminders and cleaner arrival alerts. Manage alerts in the app under Account, or reply STOP to opt out.");
  }
  return twiml(null);
}
