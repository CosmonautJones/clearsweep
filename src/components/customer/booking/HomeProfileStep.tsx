"use client";

import { useState } from "react";
import clsx from "clsx";
import { Check, ChevronDown, Gem, Lock, Plus, Repeat, ShieldCheck, Sparkles } from "lucide-react";
import { AddressInput } from "@/components/AddressInput";
import { Card } from "@/components/ui";
import { CONDITION_LABEL, FLOORING_LABEL } from "@/lib/format";
import { ENTRY_NOTES_MAX } from "@/lib/jobAccess";
import { TIER_INFO } from "@/lib/pricing";
import type { BookingType, Condition, Flooring, ServiceTier } from "@/lib/types";
import { Chip, FieldLabel, Notice, NumberStepper, RadioDot } from "./Controls";

const FLOORINGS = Object.keys(FLOORING_LABEL) as Flooring[];
const CONDITIONS: { id: Condition; blurb: string }[] = [
  { id: "light", blurb: "Tidy and cleaned regularly: mostly dust and light wear." },
  { id: "moderate", blurb: "Lived-in: some buildup in the kitchen and baths, everyday clutter." },
  { id: "heavy", blurb: "Weeks of buildup: grease, soap scum, pet hair, post-party or post-reno." },
];

/** Which tiers a booking type allows (server coerces the same way). */
export function tiersFor(t: BookingType): ServiceTier[] {
  if (t === "baseline_deep") return ["deep", "move_out"];
  if (t === "subscription_maintenance") return ["standard"];
  if (t === "credit_deep") return ["deep"];
  return ["standard", "deep", "move_out"];
}

export interface HomeForm {
  address: string;
  /** Coordinates of `address` once it is located (picked from the suggestions; typed, in the demo). Null until then. */
  lat?: number | null;
  lng?: number | null;
  /** The server's signature over the picked address; sent at checkout when cards are charged for real. */
  location_token?: string | null;
  sqft: number;
  bedrooms: number;
  bathrooms: number;
  flooring: Flooring[];
  condition: Condition;
}

const TYPE_CARD: Record<Exclude<BookingType, "baseline_deep">, { title: string; icon: React.ElementType }> = {
  subscription_maintenance: { title: "Maintenance clean", icon: Repeat },
  credit_deep: { title: "Use a deep-clean credit", icon: Gem },
  one_time: { title: "One-time clean", icon: Sparkles },
};

export function HomeProfileStep({
  bookingType,
  availableTypes,
  onBookingType,
  typeBlurb,
  home,
  onHome,
  tier,
  onTier,
  entryNotes,
  onEntryNotes,
  outOfArea,
  needsToken,
}: {
  bookingType: BookingType;
  availableTypes: BookingType[];
  onBookingType: (t: BookingType) => void;
  typeBlurb: (t: BookingType) => string;
  home: HomeForm;
  onHome: (patch: Partial<HomeForm>) => void;
  tier: ServiceTier;
  onTier: (t: ServiceTier) => void;
  entryNotes: string;
  onEntryNotes: (v: string) => void;
  /** Set when the address is outside the service area: shown under the address field. */
  outOfArea?: string | null;
  /** Real payments: the address only counts once it carries the server's signature. */
  needsToken?: boolean;
}) {
  // Entry notes are optional: keep the first screen short unless some are already on file.
  const [showEntry, setShowEntry] = useState(() => entryNotes.trim().length > 0);
  const tiers = tiersFor(bookingType);
  const toggleFloor = (f: Flooring) =>
    onHome({ flooring: home.flooring.includes(f) ? home.flooring.filter((x) => x !== f) : [...home.flooring, f] });

  return (
    <div className="space-y-6">
      {bookingType === "baseline_deep" ? (
        <div className="overflow-hidden rounded-2xl bg-hero p-4 text-white shadow-card">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-brand px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wide">
            <ShieldCheck className="h-3 w-3" /> Baseline Deep Clean
          </span>
          <p className="mt-2 text-lg font-extrabold leading-snug">Every new home starts with a deep reset.</p>
          <p className="mt-1 text-sm text-white/75">
            Your crew&apos;s After photos become your home&apos;s baseline, the photo standard every future clean is
            checked against.
          </p>
        </div>
      ) : (
        availableTypes.length > 1 && (
          <div>
            <FieldLabel>What kind of clean?</FieldLabel>
            <div className="space-y-2">
              {availableTypes.map((t) => {
                if (t === "baseline_deep") return null;
                const c = TYPE_CARD[t];
                const on = t === bookingType;
                const Icon = c.icon;
                return (
                  <button
                    key={t}
                    type="button"
                    onClick={() => onBookingType(t)}
                    className={clsx(
                      "flex w-full items-center gap-3 rounded-2xl border-2 bg-card p-3.5 text-left transition active:scale-[0.99]",
                      on ? "border-brand" : "border-line",
                    )}
                  >
                    <span
                      className={clsx(
                        "flex h-10 w-10 shrink-0 items-center justify-center rounded-full",
                        on ? "bg-brand text-white" : "bg-surface-2 text-ink-2",
                      )}
                    >
                      <Icon className="h-5 w-5" />
                    </span>
                    <span className="min-w-0 flex-1">
                      <span className="block font-extrabold">{c.title}</span>
                      <span className="block text-xs text-ink-2">{typeBlurb(t)}</span>
                    </span>
                    <RadioDot on={on} />
                  </button>
                );
              })}
            </div>
          </div>
        )
      )}

      <div>
        <FieldLabel>Service address</FieldLabel>
        <AddressInput
          variant="hero"
          label="Service address"
          value={home.address}
          resolved={home.lat != null && home.lng != null && (!needsToken || !!home.location_token)}
          onChange={(address, place) => onHome({ address, lat: place?.lat ?? null, lng: place?.lng ?? null, location_token: place?.token ?? null })}
        />
        {outOfArea && (
          <p role="alert" className="mt-2 rounded-2xl bg-amber-50 px-3.5 py-2.5 text-sm font-semibold text-amber-900">
            {outOfArea}
          </p>
        )}
      </div>

      {!showEntry ? (
        <button
          type="button"
          onClick={() => setShowEntry(true)}
          className="flex min-h-11 w-full items-center gap-2 rounded-2xl border border-dashed border-line px-3.5 text-left text-sm font-semibold text-ink-2 hover:border-brand hover:text-brand"
        >
          <Plus className="h-4 w-4 shrink-0" aria-hidden /> Add entry instructions (door code, lockbox, pets)
          <span className="ml-auto text-xs font-normal text-ink-3">Optional</span>
        </button>
      ) : (
      <div>
        <FieldLabel hint={`${entryNotes.length}/${ENTRY_NOTES_MAX}`}>Entry instructions (door code, lockbox, pets)</FieldLabel>
        <textarea
          value={entryNotes}
          onChange={(e) => onEntryNotes(e.target.value.slice(0, ENTRY_NOTES_MAX))}
          placeholder="e.g. Side door code 4821. Lockbox on the railing. Friendly dog, keep the gate closed."
          aria-label="Entry instructions (door code, lockbox, pets)"
          aria-describedby="entry-notes-help"
          rows={3}
          maxLength={ENTRY_NOTES_MAX}
          autoComplete="off"
          className="w-full resize-none rounded-2xl border border-line bg-card px-3 py-2.5 text-sm outline-none focus:border-brand"
        />
        <p id="entry-notes-help" className="mt-1 flex items-center gap-1.5 text-xs text-ink-3">
          <Lock className="h-3.5 w-3.5 shrink-0" aria-hidden /> Only you and your assigned cleaner can see this
        </p>
      </div>
      )}

      <div>
        <FieldLabel hint="Drives labor time & price">Home size</FieldLabel>
        <div className="rounded-2xl border border-line bg-card p-3.5">
          <div className="flex items-baseline justify-between">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Square feet</p>
            <p className="text-2xl font-extrabold tabular-nums">
              {home.sqft.toLocaleString()} <span className="text-sm font-bold text-ink-3">sq ft</span>
            </p>
          </div>
          <input
            type="range"
            min={400}
            max={6000}
            step={50}
            value={home.sqft}
            aria-label="Square feet"
            onChange={(e) => onHome({ sqft: Number(e.target.value) })}
            className="mt-2 w-full accent-brand"
          />
          <div className="mt-1 flex justify-between gap-2">
            {[-100, -50, 50, 100].map((d) => (
              <button
                key={d}
                type="button"
                onClick={() => onHome({ sqft: Math.min(6000, Math.max(400, home.sqft + d)) })}
                className="h-9 flex-1 rounded-full bg-surface-2 text-xs font-bold text-ink-2 active:scale-95"
              >
                {d > 0 ? `+${d}` : `−${-d}`}
              </button>
            ))}
          </div>
        </div>
        <div className="mt-2 grid grid-cols-2 gap-2">
          <NumberStepper label="Bedrooms" value={home.bedrooms} onChange={(v) => onHome({ bedrooms: v })} min={0} max={10} />
          <NumberStepper
            label="Bathrooms"
            value={home.bathrooms}
            onChange={(v) => onHome({ bathrooms: v })}
            min={0}
            max={10}
            step={0.5}
          />
        </div>
      </div>

      <div>
        <FieldLabel hint="Pick all that apply">Flooring</FieldLabel>
        <div className="flex flex-wrap gap-2">
          {FLOORINGS.map((f) => (
            <Chip key={f} on={home.flooring.includes(f)} onClick={() => toggleFloor(f)}>
              {FLOORING_LABEL[f]}
            </Chip>
          ))}
        </div>
      </div>

      <div>
        <FieldLabel>Current condition</FieldLabel>
        <div className="space-y-2">
          {CONDITIONS.map((c) => {
            const on = home.condition === c.id;
            return (
              <button
                key={c.id}
                type="button"
                onClick={() => onHome({ condition: c.id })}
                className={clsx(
                  "flex w-full items-center gap-3 rounded-2xl border-2 bg-card p-3.5 text-left transition active:scale-[0.99]",
                  on ? "border-brand" : "border-line",
                )}
              >
                <span className="min-w-0 flex-1">
                  <span className="block font-extrabold">{CONDITION_LABEL[c.id]}</span>
                  <span className="block text-xs text-ink-2">{c.blurb}</span>
                </span>
                <RadioDot on={on} />
              </button>
            );
          })}
        </div>
        <p className="mt-2 text-xs text-ink-3">
          Be honest: the crew can request a scope change on site if conditions differ, and you approve any change
          before the price moves.
        </p>
      </div>

      <div>
        <FieldLabel>{tiers.length > 1 ? "Choose a service tier" : "Service tier"}</FieldLabel>
        {tiers.length === 1 && (
          <div className="mb-2">
            <Notice>
              <span className="flex items-start gap-1.5">
                <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                {bookingType === "subscription_maintenance"
                  ? "Plan maintenance cleans use the Maintenance tier at your plan discount."
                  : "A deep-clean credit covers one Deep Clean (travel or rush fees may still apply)."}
              </span>
            </Notice>
          </div>
        )}
        <div className="space-y-2.5">
          {tiers.map((t) => (
            <TierCard key={t} tier={t} selected={tier === t} onSelect={() => onTier(t)} />
          ))}
        </div>
      </div>
    </div>
  );
}

function TierCard({ tier, selected, onSelect }: { tier: ServiceTier; selected: boolean; onSelect: () => void }) {
  const [open, setOpen] = useState(false);
  const info = TIER_INFO[tier];
  return (
    <Card className={clsx("overflow-hidden border-2 transition", selected ? "border-brand" : "border-line")}>
      <button type="button" onClick={onSelect} className="flex w-full items-start gap-3 p-4 text-left">
        <span className="min-w-0 flex-1">
          <span className="block font-extrabold">{info.label}</span>
          <span className="block text-sm text-ink-2">{info.blurb}</span>
        </span>
        <RadioDot on={selected} />
      </button>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center justify-between border-t border-line px-4 py-2.5 text-xs font-bold text-brand"
      >
        {open ? "Hide checklist" : "See what's included"}
        <ChevronDown className={clsx("h-4 w-4 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <ul className="space-y-1.5 px-4 pb-4">
          {info.checklist.map((item) => (
            <li key={item} className="flex items-start gap-2 text-sm text-ink-2">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
              {item}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
