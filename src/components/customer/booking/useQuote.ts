"use client";

import { useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { errMsg } from "@/lib/format";
import { num, type BookingType, type Condition, type Flooring, type PlanId, type Quote, type ServiceTier } from "@/lib/types";

export interface QuoteInput {
  p_booking_type: BookingType;
  p_tier: ServiceTier;
  p_sqft: number;
  p_bedrooms: number;
  p_bathrooms: number;
  p_flooring: Flooring[];
  p_condition: Condition;
  p_lat: number;
  p_lng: number;
  p_scheduled_window: string | null;
  p_plan: PlanId | null;
}

/** jsonb numbers come through as numbers, but be defensive (and keep `muted`). */
export function normalizeQuote(q: Quote): Quote {
  const n = (v: unknown) => num(v);
  return {
    ...q,
    lines: (q.lines ?? []).map((l) => ({ label: l.label, amount: n(l.amount), ...(l.muted ? { muted: true } : {}) })),
    deep_rate: n(q.deep_rate),
    clean_subtotal: n(q.clean_subtotal),
    full_value: n(q.full_value),
    discount: n(q.discount),
    distance_miles: q.distance_miles == null ? null : n(q.distance_miles),
    free_radius_miles: q.free_radius_miles == null ? null : n(q.free_radius_miles),
    travel_fee: n(q.travel_fee),
    travel_fee_cleaner: n(q.travel_fee_cleaner),
    travel_fee_business: n(q.travel_fee_business),
    rush: !!q.rush,
    rush_fee: n(q.rush_fee),
    total: n(q.total),
    deposit: n(q.deposit),
    balance: n(q.balance),
    deposit_pct: n(q.deposit_pct),
    labor_hours: n(q.labor_hours),
    crew_payout: n(q.crew_payout),
    business_take: n(q.business_take),
    cancel_free_hours: q.cancel_free_hours == null ? 48 : n(q.cancel_free_hours),
    rush_hours: q.rush_hours == null ? 24 : n(q.rush_hours),
  };
}

/**
 * Live server quote (rpc quote_job), debounced. Pass null to skip.
 * Keeps the last good quote on screen while a new one loads; stale responses are dropped.
 */
export function useQuote(input: QuoteInput | null, delay = 300) {
  const [quote, setQuote] = useState<Quote | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);
  const key = input ? JSON.stringify(input) : null;

  useEffect(() => {
    if (!key) {
      seq.current++; // drop any in-flight response
      setQuote(null);
      setLoading(false);
      return;
    }
    const id = ++seq.current;
    setLoading(true);
    const t = setTimeout(async () => {
      const { data, error: e } = await supabase().rpc("quote_job", JSON.parse(key));
      if (id !== seq.current) return;
      setLoading(false);
      if (e || !data) {
        setError(errMsg(e ?? "Couldn't price this clean"));
        return;
      }
      setError(null);
      setQuote(normalizeQuote(data as Quote));
    }, delay);
    return () => clearTimeout(t);
  }, [key, delay]);

  return { quote, loading, error };
}
