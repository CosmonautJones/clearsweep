"use client";

import { useEffect, useState } from "react";
import { supabase } from "@/lib/supabase";
import { DEFAULT_MAX_DAYS_AHEAD, maxDaysAhead } from "@/lib/monthGrid";

let cached: number | null = null;

/**
 * How many days ahead a clean can be booked (`rate_card.max_days_ahead`). A database without the
 * column has no limit of its own, so the calendar simply uses the default.
 */
export function useMaxDaysAhead(): number {
  const [days, setDays] = useState(cached ?? DEFAULT_MAX_DAYS_AHEAD);
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const { data, error } = await supabase().from("rate_card").select("max_days_ahead").limit(1).maybeSingle();
        if (error || !data) return;
        cached = maxDaysAhead((data as { max_days_ahead?: unknown }).max_days_ahead);
        if (alive) setDays(cached);
      } catch {
        // Keep the default.
      }
    })();
    return () => {
      alive = false;
    };
  }, []);
  return days;
}
