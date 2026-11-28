"use client";

import { useEffect, useState } from "react";
import { APP_MODE, IS_DEMO } from "@/lib/mode";
import { fetchDbPaymentsMode } from "./client";
import { resolvePaymentsMode, type PaymentsMode } from "./mode";

export const STRIPE_PUBLISHABLE_KEY = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? "";

// One read per page load, shared by every component that asks.
let cached: PaymentsMode | null = IS_DEMO ? "simulated" : null;
let pending: Promise<PaymentsMode> | null = null;
const RETRY_MS = [1500, 4000];

async function load(): Promise<{ mode: PaymentsMode; certain: boolean }> {
  for (let attempt = 0; ; attempt++) {
    try {
      const dbMode = await fetchDbPaymentsMode();
      return { mode: resolvePaymentsMode({ appMode: APP_MODE, dbMode, publishableKey: STRIPE_PUBLISHABLE_KEY }), certain: true };
    } catch {
      // We can't tell which flow applies, and booking needs the database anyway.
      if (attempt >= RETRY_MS.length) return { mode: "unavailable", certain: false };
      await new Promise((r) => setTimeout(r, RETRY_MS[attempt]));
    }
  }
}

/**
 * Which payment flow to show: `simulated` (the demo, and any database not switched to Stripe),
 * `stripe`, or `unavailable` (database says Stripe but this build has no publishable key).
 * `null` while the first read is in flight. The demo answers `simulated` without asking.
 */
export function usePaymentsMode(): PaymentsMode | null {
  const [mode, setMode] = useState<PaymentsMode | null>(cached);
  useEffect(() => {
    if (cached) return setMode(cached);
    let alive = true;
    pending ??= load().then((r) => {
      // A failed read is not remembered: the next screen asks again.
      if (r.certain) cached = r.mode;
      pending = null;
      return r.mode;
    });
    void pending.then((m) => alive && setMode(m));
    return () => {
      alive = false;
    };
  }, []);
  return mode;
}
