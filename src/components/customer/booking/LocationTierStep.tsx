"use client";

import { useState } from "react";
import clsx from "clsx";
import { Check, ChevronDown, Gift, Lock, MapPin } from "lucide-react";
import { Card } from "@/components/ui";
import { TIER_INFO, CREDITS_FOR_FREE_DEEP } from "@/lib/pricing";
import type { BookingType, ServiceTier } from "@/lib/types";
import { tierRates } from "./lines";

const TIERS: ServiceTier[] = ["standard", "deep", "move_out"];

/** Why a tier is locked for this booking (null = free choice). */
export function tierLockReason(bookingType: BookingType, redeem: boolean): string | null {
  if (bookingType === "subscription_deep_baseline")
    return "Subscriptions start with a Deep Clean — its After photos become your home's visual Baseline.";
  if (bookingType === "subscription_maintenance")
    return "Maintenance cleans use the Standard tier at 20% off, compared against your Baseline.";
  if (redeem) return `Your ${CREDITS_FOR_FREE_DEEP} Clean Credits redeem for a free Deep Clean.`;
  return null;
}

export function LocationTierStep({
  bookingType,
  address,
  onAddress,
  tier,
  onTier,
  redeem,
  onRedeem,
  credits,
}: {
  bookingType: BookingType;
  address: string;
  onAddress: (v: string) => void;
  tier: ServiceTier;
  onTier: (t: ServiceTier) => void;
  redeem: boolean;
  onRedeem: (v: boolean) => void;
  credits: number;
}) {
  const lock = tierLockReason(bookingType, redeem);
  const canRedeem = bookingType === "pay_per_clean" && credits >= CREDITS_FOR_FREE_DEEP;

  return (
    <div className="space-y-5">
      <div>
        <label htmlFor="address" className="mb-1.5 block text-sm font-bold">
          Where should we clean?
        </label>
        <div className="flex items-center gap-2 rounded-2xl border border-line bg-white px-3 focus-within:border-brand focus-within:ring-2 focus-within:ring-brand/20">
          <MapPin className="h-5 w-5 shrink-0 text-brand" />
          <input
            id="address"
            value={address}
            onChange={(e) => onAddress(e.target.value)}
            placeholder="Street address, city"
            autoComplete="street-address"
            className="w-full bg-transparent py-3.5 text-[15px] outline-none placeholder:text-ink-3"
          />
        </div>
      </div>

      {canRedeem && (
        <button
          type="button"
          onClick={() => onRedeem(!redeem)}
          className={clsx(
            "flex w-full items-center gap-3 rounded-2xl border-2 p-3.5 text-left transition",
            redeem ? "border-brand bg-brand-soft" : "border-line bg-white",
          )}
        >
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand text-white">
            <Gift className="h-5 w-5" />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block font-bold">Redeem {CREDITS_FOR_FREE_DEEP} credits</span>
            <span className="block text-sm text-ink-2">Get this Deep Clean for $0. You have {credits} credits.</span>
          </span>
          <span
            className={clsx(
              "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2",
              redeem ? "border-brand bg-brand text-white" : "border-line",
            )}
          >
            {redeem && <Check className="h-4 w-4" />}
          </span>
        </button>
      )}

      <div>
        <p className="mb-1.5 text-sm font-bold">Choose a service tier</p>
        {lock && (
          <p className="mb-2 flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2 text-xs font-medium text-ink-2">
            <Lock className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {lock}
          </p>
        )}
        <div className="space-y-2.5">
          {TIERS.map((t) => (
            <TierCard key={t} tier={t} selected={tier === t} disabled={!!lock && tier !== t} onSelect={() => onTier(t)} />
          ))}
        </div>
      </div>
    </div>
  );
}

function TierCard({
  tier,
  selected,
  disabled,
  onSelect,
}: {
  tier: ServiceTier;
  selected: boolean;
  disabled: boolean;
  onSelect: () => void;
}) {
  const [open, setOpen] = useState(false);
  const info = TIER_INFO[tier];
  const r = tierRates(tier);
  return (
    <Card
      className={clsx(
        "overflow-hidden border-2 transition",
        selected ? "border-brand" : "border-transparent",
        disabled && "opacity-45",
      )}
    >
      <button
        type="button"
        disabled={disabled}
        onClick={onSelect}
        className="flex w-full items-start gap-3 p-4 text-left disabled:cursor-not-allowed"
      >
        <span
          className={clsx(
            "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2",
            selected ? "border-brand bg-brand text-white" : "border-line",
          )}
        >
          {selected && <Check className="h-4 w-4" />}
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex items-baseline justify-between gap-2">
            <span className="font-extrabold">{info.label}</span>
            <span className="shrink-0 text-sm font-bold">
              ${r.base} <span className="font-medium text-ink-3">+ ${r.perRoom}/room</span>
            </span>
          </span>
          <span className="block text-sm text-ink-2">{info.blurb}</span>
        </span>
      </button>
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="flex w-full items-center justify-between border-t border-line px-4 py-2.5 text-sm font-semibold text-brand"
      >
        What&apos;s included
        <ChevronDown className={clsx("h-4 w-4 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <ul className="space-y-1.5 px-4 pb-4">
          {info.checklist.map((item) => (
            <li key={item} className="flex items-start gap-2 text-sm text-ink-2">
              <Check className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
              {item}
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}
