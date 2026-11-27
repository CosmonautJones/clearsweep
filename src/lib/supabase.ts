"use client";

import { createBrowserClient } from "@supabase/ssr";
import type { SupabaseClient } from "@supabase/supabase-js";

let client: SupabaseClient | null = null;

/** Singleton browser Supabase client. The whole app is client-rendered (demo PWA). */
export function supabase(): SupabaseClient {
  if (client) return client;
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY");
  client = createBrowserClient(url, key);
  return client;
}

export const DEMO_PASSWORD = "clearsweep-demo";
export const DEMO_ACCOUNTS = {
  customer: { email: "customer@clearsweep.demo", name: "Alex Rivera" },
  crew: { email: "crew@clearsweep.demo", name: "Jordan Lee · Sparkle Squad" },
  owner: { email: "owner@clearsweep.demo", name: "BrightClean · Owner" },
} as const;
