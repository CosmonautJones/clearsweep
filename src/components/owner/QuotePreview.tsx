"use client";

import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { AlertTriangle, Calculator, Zap } from "lucide-react";
import { ErrorNote, Spinner } from "@/components/ui";
import { Chips, NumField, Panel, Toggle } from "./OwnerUI";
import { supabase } from "@/lib/supabase";
import { CONDITION_LABEL, duration, errMsg, FLOORING_LABEL, money, TIER_LABEL } from "@/lib/format";
import { num } from "@/lib/types";
import type { BookingType, Condition, Flooring, PlanId, Quote, ServiceTier } from "@/lib/types";

const PRESETS = [
  // Fixed sample homes (410 E Cross St, 215 N Huron St, 1020 Packard St, 118 W Main St).
  { id: "hub", label: "At the hub · Ypsilanti", lat: 42.2459, lng: -83.6087 },
  { id: "ypsi", label: "Downtown Ypsi", lat: 42.2437, lng: -83.6143 },
  { id: "a2", label: "Ann Arbor", lat: 42.2689, lng: -83.7362 },
  { id: "brighton", label: "Brighton", lat: 42.5295, lng: -83.7802 },
] as const;
type PresetId = (typeof PRESETS)[number]["id"];

const KIND: { id: BookingType; label: string }[] = [
  { id: "baseline_deep", label: "New client baseline" },
  { id: "one_time", label: "One-time" },
  { id: "subscription_maintenance", label: "Plan maintenance" },
];

function normalizeQuote(q: Record<string, unknown>): Quote {
  const n = (k: string) => num(q[k]);
  return {
    ...(q as unknown as Quote),
    lines: (((q.lines as Quote["lines"]) ?? []) as Quote["lines"]).map((l) => ({ ...l, amount: num(l.amount) })),
    total: n("total"),
    deposit: n("deposit"),
    balance: n("balance"),
    crew_payout: n("crew_payout"),
    business_take: n("business_take"),
    labor_hours: n("labor_hours"),
    travel_fee: n("travel_fee"),
    travel_fee_cleaner: n("travel_fee_cleaner"),
    travel_fee_business: n("travel_fee_business"),
    rush_fee: n("rush_fee"),
    distance_miles: q.distance_miles == null ? null : n("distance_miles"),
    deposit_pct: n("deposit_pct"),
  };
}

/** Sample-home quote using the SAVED rate card (rpc quote_job). */
export function QuotePreview({ dirty, version }: { dirty: boolean; version: string }) {
  const [kind, setKind] = useState<BookingType>("baseline_deep");
  const [tier, setTier] = useState<ServiceTier>("deep");
  const [plan, setPlan] = useState<PlanId>("plus");
  const [sqft, setSqft] = useState("1800");
  const [bd, setBd] = useState("3");
  const [ba, setBa] = useState("2");
  const [floors, setFloors] = useState<Flooring[]>(["hardwood", "tile"]);
  const [cond, setCond] = useState<Condition>("moderate");
  const [where, setWhere] = useState<PresetId>("a2");
  const [rush, setRush] = useState(false);
  const [quote, setQuote] = useState<Quote | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  // Keep tier valid for the booking type.
  const tiers: ServiceTier[] =
    kind === "baseline_deep" ? ["deep", "move_out"] : kind === "subscription_maintenance" ? ["standard"] : ["standard", "deep", "move_out"];
  const effTier = tiers.includes(tier) ? tier : tiers[0];

  useEffect(() => {
    const s = parseInt(sqft, 10);
    const b = parseInt(bd, 10);
    const bath = parseFloat(ba);
    if (!(s > 0) || !(b >= 0) || !(bath >= 0)) return;
    const id = ++seq.current;
    const t = setTimeout(async () => {
      setLoading(true);
      const { lat, lng } = PRESETS.find((p) => p.id === where)!;
      const when = new Date(Date.now() + (rush ? 6 : 72) * 3600_000).toISOString();
      const { data, error: e } = await supabase().rpc("quote_job", {
        p_booking_type: kind,
        p_tier: effTier,
        p_sqft: s,
        p_bedrooms: b,
        p_bathrooms: bath,
        p_flooring: floors,
        p_condition: cond,
        p_lat: lat,
        p_lng: lng,
        p_scheduled_window: when,
        p_plan: kind === "subscription_maintenance" ? plan : null,
      });
      if (id !== seq.current) return;
      setLoading(false);
      if (e) {
        setError(errMsg(e));
        setQuote(null);
      } else {
        setError(null);
        setQuote(normalizeQuote((data ?? {}) as Record<string, unknown>));
      }
    }, 300);
    return () => clearTimeout(t);
  }, [kind, effTier, plan, sqft, bd, ba, floors, cond, where, rush, version]);

  const toggleFloor = (f: Flooring) =>
    setFloors((cur) => (cur.includes(f) ? (cur.length > 1 ? cur.filter((x) => x !== f) : cur) : [...cur, f]));

  return (
    <Panel
      title={
        <span className="flex items-center gap-2">
          <Calculator className="h-5 w-5 text-brand" /> Live quote preview
        </span>
      }
      action={loading ? <Spinner className="h-4 w-4" /> : null}
    >
      {dirty && (
        <p className="mb-3 flex items-center gap-2 rounded-xl bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">
          <AlertTriangle className="h-4 w-4 shrink-0" /> Preview uses your saved rates — save to update it.
        </p>
      )}

      <div className="space-y-3">
        <Chips options={KIND} value={kind} onChange={setKind} />
        <div className="flex flex-wrap items-center gap-2">
          <Chips options={tiers.map((t) => ({ id: t, label: TIER_LABEL[t] }))} value={effTier} onChange={setTier} />
          {kind === "subscription_maintenance" && (
            <Chips
              options={[
                { id: "essential" as PlanId, label: "Essential" },
                { id: "plus" as PlanId, label: "Plus" },
                { id: "premium" as PlanId, label: "Premium" },
              ]}
              value={plan}
              onChange={setPlan}
            />
          )}
        </div>
        <div className="grid grid-cols-3 gap-2">
          <NumField label="Sq ft" value={sqft} onChange={setSqft} step={100} />
          <NumField label="Bedrooms" value={bd} onChange={setBd} step={1} />
          <NumField label="Bathrooms" value={ba} onChange={setBa} step={0.5} />
        </div>
        <div>
          <p className="mb-1 text-xs font-semibold text-ink-2">Flooring</p>
          <Chips
            multi
            options={(Object.keys(FLOORING_LABEL) as Flooring[]).map((f) => ({ id: f, label: FLOORING_LABEL[f] }))}
            value={floors}
            onChange={toggleFloor}
          />
        </div>
        <div>
          <p className="mb-1 text-xs font-semibold text-ink-2">Condition</p>
          <Chips options={(Object.keys(CONDITION_LABEL) as Condition[]).map((c) => ({ id: c, label: CONDITION_LABEL[c] }))} value={cond} onChange={setCond} />
        </div>
        <div>
          <p className="mb-1 text-xs font-semibold text-ink-2">Address</p>
          <Chips options={PRESETS.map((p) => ({ id: p.id, label: p.label }))} value={where} onChange={setWhere} />
        </div>
        <div className="flex items-center justify-between rounded-xl bg-surface-2 px-3 py-2">
          <span className="flex items-center gap-1.5 text-sm font-semibold">
            <Zap className="h-4 w-4 text-brand" /> Rush (booked for today)
          </span>
          <Toggle on={rush} onChange={setRush} label="Rush booking" />
        </div>
      </div>

      <div className="mt-4">
        <ErrorNote>{error}</ErrorNote>
        {quote?.serviceable === false && (
          <p className="mb-2 flex items-center gap-2 rounded-xl bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-800">
            <AlertTriangle className="h-4 w-4 shrink-0" /> Outside the service area
            {quote.max_service_miles != null ? ` (limit ${num(quote.max_service_miles)} mi)` : ""}: customers here can&apos;t book.
          </p>
        )}
        {quote && (
          <div className={clsx("overflow-hidden rounded-2xl border border-line transition", loading && "opacity-60")}>
            <ul className="divide-y divide-line">
              {quote.lines.map((l, i) => (
                <li key={i} className={clsx("flex items-center justify-between gap-3 px-3 py-2 text-sm", l.muted && "text-ink-3")}>
                  <span className="min-w-0">{l.label}</span>
                  <span className={clsx("shrink-0 whitespace-nowrap tabular-nums", !l.muted && "font-semibold")}>
                    {l.amount < 0 ? `−${money(-l.amount)}` : money(l.amount)}
                  </span>
                </li>
              ))}
            </ul>
            <div className="flex items-center justify-between bg-ink px-3 py-3 text-white">
              <span className="font-bold">Total</span>
              <span className="text-xl font-black tabular-nums">{money(quote.total)}</span>
            </div>
            <div className="grid grid-cols-2 gap-px bg-line">
              <Stat label={`Deposit (${Math.round(quote.deposit_pct * 100)}%)`} value={money(quote.deposit)} />
              <Stat label="Balance after walk-through" value={money(quote.balance)} />
              <Stat label="Cleaner payout" value={money(quote.crew_payout)} />
              <Stat label="Business take" value={money(quote.business_take)} strong />
              <Stat label="Labor" value={duration(Math.round(quote.labor_hours * 60))} />
              <Stat
                label="Travel"
                value={
                  quote.travel_fee > 0
                    ? `${money(quote.travel_fee)} · ${quote.distance_miles ?? "?"} mi`
                    : `Free · ${quote.distance_miles ?? "?"} mi`
                }
              />
            </div>
            {quote.travel_fee > 0 && (
              <p className="bg-surface-2 px-3 py-2 text-[11px] text-ink-3">
                Travel split: {money(quote.travel_fee_cleaner)} to the cleaner, {money(quote.travel_fee_business)} to BrightClean
                {quote.hub_name ? ` · nearest hub ${quote.hub_name}` : ""}.
              </p>
            )}
          </div>
        )}
      </div>
    </Panel>
  );
}

function Stat({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className="bg-white px-3 py-2">
      <p className="text-[11px] font-semibold text-ink-3">{label}</p>
      <p className={clsx("tabular-nums", strong ? "text-base font-black text-brand" : "font-bold")}>{value}</p>
    </div>
  );
}
