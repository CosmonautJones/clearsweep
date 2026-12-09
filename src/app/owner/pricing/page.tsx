"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDown, Crown, PencilLine } from "lucide-react";
import { Button, ErrorNote, PageLoader } from "@/components/ui";
import { Panel } from "@/components/owner/OwnerUI";
import { RateCardForm, ReviewLinkForm } from "@/components/owner/RateCardForm";
import { QuotePreview } from "@/components/owner/QuotePreview";
import { usePlans, useRateCard } from "@/components/owner/data";
import { pct } from "@/lib/format";
import { IS_DEMO } from "@/lib/mode";

export default function OwnerPricing() {
  const { rate, error, loading, reload } = useRateCard();
  const { plans, error: planErr } = usePlans();
  const [dirty, setDirty] = useState(false);
  // 1.9.0: on a phone the quote preview sits below the long rate form. After a save, a button
  // takes the owner straight to it instead of a long scroll.
  const [saved, setSaved] = useState(false);
  const previewRef = useRef<HTMLDivElement>(null);
  const onSaved = async () => {
    setSaved(true);
    await reload();
  };
  useEffect(() => {
    if (!saved) return;
    const t = setTimeout(() => setSaved(false), 10_000);
    return () => clearTimeout(t);
  }, [saved]);
  const showPreview = () => {
    setSaved(false);
    previewRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  };

  if (loading) return <PageLoader />;
  if (!rate)
    return (
      <div className="space-y-3 pt-6">
        <ErrorNote>{error ?? "Couldn't load the rate card"}</ErrorNote>
        <Button variant="secondary" full onClick={reload}>
          Try again
        </Button>
      </div>
    );

  return (
    <div className="space-y-4">
      <div className="pt-1">
        <p className="text-xs font-bold uppercase tracking-wider text-brand">BrightClean · Owner</p>
        <h1 className="text-[26px] font-black leading-tight tracking-tight">Pricing & policies</h1>
      </div>

      {IS_DEMO && (
        <p className="flex items-start gap-2 rounded-2xl border border-amber-200 bg-amber-50 px-3.5 py-3 text-sm text-amber-900">
          <PencilLine className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <b>Demo rates</b> — edit to test how changes affect quotes. Changes apply to new quotes right away; booked jobs keep their price.
          </span>
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-[1fr_minmax(0,22rem)] md:items-start">
        <div className="space-y-4 md:order-1">
          <RateCardForm rate={rate} onSaved={onSaved} onDirty={setDirty} />
          <ReviewLinkForm rate={rate} onSaved={reload} />
        </div>

        <div className="space-y-4 md:sticky md:top-16 md:order-2">
          <div ref={previewRef} className="scroll-mt-16">
            <QuotePreview dirty={dirty} version={rate.updated_at} />
          </div>

          <Panel
            title={
              <span className="flex items-center gap-2">
                <Crown className="h-5 w-5 text-brand" /> Subscription plans
              </span>
            }
          >
            <ErrorNote>{planErr}</ErrorNote>
            {!plans ? (
              !planErr && <p className="text-sm text-ink-3">Loading plans…</p>
            ) : (
              <ul className="space-y-2">
                {plans.map((p) => (
                  <li key={p.id} className="rounded-xl border border-line p-3">
                    <div className="flex items-baseline justify-between gap-2">
                      <p className="font-extrabold">{p.label}</p>
                      <p className="text-xs font-semibold text-ink-3">{p.cadence}</p>
                    </div>
                    <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] font-bold">
                      <span className="rounded-full bg-brand-soft px-2 py-0.5 text-brand-dark">−{pct(p.maintenance_discount)} maintenance</span>
                      <span className="rounded-full bg-surface-2 px-2 py-0.5 text-ink-2">
                        About {p.deep_credits_per_year} free deep clean{p.deep_credits_per_year === 1 ? "" : "s"}/yr
                      </span>
                      {p.rush_discount > 0 && (
                        <span className="rounded-full bg-surface-2 px-2 py-0.5 text-ink-2">
                          {p.rush_discount >= 1 ? "Free rush" : `−${pct(p.rush_discount)} rush`}
                        </span>
                      )}
                    </div>
                    {p.perks.length > 0 && <p className="mt-1.5 text-xs text-ink-3">{p.perks.join(" · ")}</p>}
                  </li>
                ))}
              </ul>
            )}
            <p className="mt-2 text-[11px] text-ink-3">
              {IS_DEMO ? "Plans are read-only in this demo." : "Plan discounts apply automatically to active members' maintenance visits."}
            </p>
          </Panel>
        </div>
      </div>
      {saved && !dirty && (
        <div className="pointer-events-none fixed inset-x-0 bottom-24 z-[600] flex justify-center px-4 md:hidden">
          <Button className="pointer-events-auto shadow-lg" onClick={showPreview}>
            <ArrowDown className="h-4 w-4" /> Saved. See the new quote
          </Button>
        </div>
      )}
    </div>
  );
}
