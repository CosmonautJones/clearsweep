"use client";

import { useEffect, useState } from "react";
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
    ...(typeof q.serviceable === "boolean" ? { serviceable: q.serviceable } : {}),
    ...(q.max_service_miles == null ? {} : { max_service_miles: n(q.max_service_miles) }),
  };
}

/**
 * Live server quote (rpc quote_job), debounced. Pass null to skip.
 * Only exposes a quote for the current inputs.
 */
export function useQuote(input: QuoteInput | null, delay = 300) {
  const [result, setResult] = useState<{ key: string; revision: number; quote?: Quote; error?: string } | null>(null);
  const [revision, setRevision] = useState(0);
  const key = input ? JSON.stringify(input) : null;
  useEffect(() => {
    if (!key) return;
    let active = true;
    const timer = setTimeout(async () => {
      try {
        const { data, error } = await supabase().rpc("quote_job", JSON.parse(key));
        if (error || !data) throw error ?? new Error("Couldn’t price this clean");
        if (active) setResult({ key, revision, quote: normalizeQuote(data as Quote) });
      } catch (error) {
        if (active) setResult({ key, revision, error: errMsg(error) });
      }
    }, delay);
    return () => { active = false; clearTimeout(timer); };
  }, [key, revision, delay]);
  const current = result?.key === key && result.revision === revision ? result : null;
  return {
    quote: current?.quote ?? null, loading: !!key && !current, error: current?.error ?? null,
    retry: () => setRevision(n => n + 1),
  };
}
