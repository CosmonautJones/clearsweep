import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";
import { secretMatches } from "@/lib/notify/auth";
import { dispatchConfigFromEnv } from "@/lib/notify/config";
import { DispatchError, runDispatch } from "@/lib/notify/dispatch";
import type { DispatchSummary } from "@/lib/notify/summary";
import { serverEnv } from "@/lib/server/env";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function json(body: DispatchSummary | { error: string }, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
}

/**
 * POST /api/notify/dispatch — called by the database (pg_net trigger + cron) with `x-notify-secret`.
 * Sends push, email and texts for undelivered notifications and returns {processed, pushed, emailed, texted, failed}.
 * The service-role key, VAPID private key and Resend key are read here only, on the server.
 */
export async function POST(request: Request) {
  const secret = serverEnv("NOTIFY_SECRET");
  const serviceKey = serverEnv("SUPABASE_SERVICE_ROLE_KEY");
  const url = serverEnv("NEXT_PUBLIC_SUPABASE_URL");
  if (!secret || !serviceKey || !url) return json({ error: "Notification delivery is not configured" }, 503);
  if (!secretMatches(request.headers.get("x-notify-secret"), secret)) return json({ error: "Unauthorized" }, 401);

  try {
    const db = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
    return json(await runDispatch(db, dispatchConfigFromEnv(process.env, new URL(request.url).origin)));
  } catch (e) {
    // Only the failing step is logged: never keys, addresses, endpoints or message bodies.
    console.error(`notify: ${e instanceof DispatchError ? e.message : "dispatch failed"}`);
    return json({ error: "Notification delivery failed" }, 500);
  }
}
