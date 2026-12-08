"use client";

import clsx from "clsx";
import { Check, Crown, Wallet } from "lucide-react";
import { ErrorNote, Spinner } from "@/components/ui";
import { pct } from "@/lib/format";
import type { PlanId, SubscriptionPlan } from "@/lib/types";
import { RadioDot } from "./Controls";

/** Baseline-only step: Pay as you go vs a plan (activates when the baseline is approved). */
export function PlanStep({
  plans,
  error,
  plan,
  onPlan,
}: {
  plans: SubscriptionPlan[] | null;
  error: string | null;
  plan: PlanId | null;
  onPlan: (p: PlanId | null) => void;
}) {
  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-extrabold">Keep it clean after the baseline?</h2>
        <p className="text-sm text-ink-2">
          $0/mo membership fee — you only pay per scheduled visit at your discounted rate, and earn 1 free Deep Clean
          credit every 12 completed maintenance visits. Plans activate after your baseline is approved.
        </p>
      </div>

      <div role="radiogroup" aria-label="Cleaning plan" className="space-y-3">
      <button
        type="button"
        role="radio"
        aria-checked={plan === null}
        onClick={() => onPlan(null)}
        className={clsx(
          "flex w-full items-center gap-3 rounded-2xl border-2 bg-card p-4 text-left transition active:scale-[0.99]",
          plan === null ? "border-brand" : "border-line",
        )}
      >
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 text-ink-2">
          <Wallet className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block font-extrabold">Pay as you go</span>
          <span className="block text-xs text-ink-2">Book one-time cleans whenever you like. No commitment.</span>
        </span>
        <RadioDot on={plan === null} />
      </button>

      <ErrorNote>{error}</ErrorNote>
      {plans === null ? (
        <div className="flex justify-center py-6">
          <Spinner />
        </div>
      ) : (
        plans.map((p) => {
          const on = plan === p.id;
          const popular = p.id === "plus";
          return (
            <button
              key={p.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => onPlan(p.id)}
              className={clsx(
                "relative w-full overflow-hidden rounded-2xl border-2 bg-card text-left shadow-card transition active:scale-[0.99]",
                on ? "border-brand" : "border-line",
              )}
            >
              {popular && (
                <span className="absolute right-0 top-0 rounded-bl-xl bg-brand px-2.5 py-1 text-[10px] font-extrabold uppercase tracking-wide text-white">
                  Most popular
                </span>
              )}
              <div className="flex items-start gap-3 p-4">
                <span
                  className={clsx(
                    "flex h-10 w-10 shrink-0 items-center justify-center rounded-full",
                    on ? "bg-brand text-white" : "bg-brand-soft text-brand",
                  )}
                >
                  <Crown className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-lg font-extrabold leading-tight">{p.label}</span>
                  <span className="block text-xs font-semibold text-ink-3">{p.cadence}</span>
                  <span className="mt-2 flex flex-wrap gap-1.5">
                    <Tag>{pct(p.maintenance_discount)} off maintenance</Tag>
                    <Tag>
                      {p.deep_credits_per_year} deep credit{p.deep_credits_per_year === 1 ? "" : "s"}/yr
                    </Tag>
                    {p.rush_discount > 0 && (
                      <Tag>{p.rush_discount >= 1 ? "Free rush" : `${pct(p.rush_discount)} off rush`}</Tag>
                    )}
                  </span>
                  <ul className="mt-2.5 space-y-1">
                    {p.perks.map((perk) => (
                      <li key={perk} className="flex items-start gap-1.5 text-xs text-ink-2">
                        <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" /> {perk}
                      </li>
                    ))}
                  </ul>
                </span>
                <span className="mt-6">
                  <RadioDot on={on} />
                </span>
              </div>
            </button>
          );
        })
      )}
      </div>
    </div>
  );
}

function Tag({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-md bg-surface-2 px-2 py-0.5 text-[11px] font-bold text-ink-2">{children}</span>
  );
}
