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

// Shared password of the seeded demo accounts. Compiled out of live builds (the env check is inlined
// at build time), and go_live() deletes those accounts from a production database anyway.
export const DEMO_PASSWORD = process.env.NEXT_PUBLIC_APP_MODE === "live" ? "" : "clearsweep-demo";
export const DEMO_ACCOUNTS = {
  newcomer: { email: "new@clearsweep.demo", name: "Sam Brooks" },
  customer: { email: "customer@clearsweep.demo", name: "Alex Rivera" },
  crew: { email: "crew@clearsweep.demo", name: "Jordan Lee · Sparkle Squad" },
  owner: { email: "owner@clearsweep.demo", name: "BrightClean · Owner" },
} as const;

export type DemoAccount = keyof typeof DEMO_ACCOUNTS;

/** Home route for each role (pure; lives in authLogic so it can be unit-tested). */
export { homeFor } from "./authLogic";

/** Display copy for the role switcher / landing. */
export const ROLE_INFO: Record<DemoAccount, { label: string; who: string }> = {
  newcomer: { label: "First-time customer", who: "Sam · baseline booking" },
  customer: { label: "Customer", who: "Alex · Plus member" },
  crew: { label: "Cleaning Crew", who: "Jordan · Sparkle Squad" },
  owner: { label: "Business Owner", who: "BrightClean" },
};
