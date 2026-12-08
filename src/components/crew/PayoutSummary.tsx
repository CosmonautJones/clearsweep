"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Hourglass, PartyPopper, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { duration, money } from "@/lib/format";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";
import { Stat } from "./CrewUI";
import { timeLeft } from "./crewData";

export interface PayoutData {
  /** Total payout (clean + travel + optional tip). */
  payout: number;
  clean: number;
  travel: number;
  tip?: number;
  /** Minutes on the job (null if unknown). */
  mins: number | null;
}

/** Big payout block with the clean / travel / tip split. */
export function PayoutBreakdown({ data, label = "You earned", note }: { data: PayoutData; label?: string; note?: string }) {
  // Only simulated payments are called simulated; with real cards BrightClean pays cleaners through payroll.
  const mode = usePaymentsMode();
  const fallback = mode === "simulated" ? "Simulated payout · demo mode" : mode ? "Paid by BrightClean through payroll" : "\u00a0";
  const tip = data.tip ?? 0;
  return (
    <div className="space-y-3">
      <div className="rounded-2xl bg-hero px-4 py-5 text-center text-white">
        <div className="text-xs font-bold uppercase tracking-widest text-white/60">{label}</div>
        <div className="mt-1 text-5xl font-black tracking-tight text-brand tabular-nums">{money(data.payout + tip)}</div>
        <div className="mt-1 text-xs text-white/70">{note ?? fallback}</div>
      </div>
      <div className={tip > 0 ? "grid grid-cols-2 gap-2 sm:grid-cols-4" : "grid grid-cols-3 gap-2"}>
        <Stat label="Cleaning" value={money(data.clean)} />
        <Stat label="Travel" value={money(data.travel)} />
        {tip > 0 && <Stat label="Tip (100%)" value={money(tip)} />}
        <Stat label="Time" value={data.mins == null ? "—" : duration(Math.max(1, data.mins))} />
      </div>
    </div>
  );
}

/** Re-renders every 30 s so countdowns stay fresh. */
export function useNow(ms = 30_000) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

function autoApproveLine(iso: string | null | undefined, now: number) {
  if (!iso) return "The clean will be approved automatically when its review window ends.";
  const left = timeLeft(iso, now);
  const at = new Date(iso).toLocaleString("en-US", { weekday: "short", hour: "numeric", minute: "2-digit" });
  return left ? `Auto-approves in ${left} (${at}) if they don't respond.` : "Auto-approval is due now.";
}

/** Shown right after submit_job succeeds. */
export function SubmitSheet({
  data,
  autoApproveAt,
  touchUp,
  onClose,
}: {
  data: PayoutData | null;
  autoApproveAt: string | null;
  touchUp: boolean;
  onClose: () => void;
}) {
  const router = useRouter();
  const now = useNow();
  return (
    <Sheet
      open={!!data}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <PartyPopper className="h-5 w-5 text-brand" /> {touchUp ? "Touch-up submitted!" : "Submitted for walk-through!"}
        </span>
      }
      footer={
        <div className="flex gap-2">
          <Button variant="secondary" className="flex-1" onClick={() => router.push("/crew/earnings")}>
            Earnings
          </Button>
          <Button className="flex-1" onClick={() => router.push("/crew")}>
            Find next job
          </Button>
        </div>
      }
    >
      {data && (
        <div className="space-y-3 pb-2">
          <PayoutBreakdown data={data} label="Pending payout" note="Released on walk-through approval" />
          <div className="flex gap-2 rounded-xl bg-violet-50 px-3 py-2.5 text-sm text-violet-900">
            <Hourglass className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              <span className="font-bold">Customer can now review</span> your before &amp; after photos room by room.{" "}
              {autoApproveLine(autoApproveAt, now)}
            </p>
          </div>
        </div>
      )}
    </Sheet>
  );
}

/** pending_review: waiting for the customer's digital walk-through. */
export function PendingReviewCard({ autoApproveAt, payout }: { autoApproveAt: string | null; payout: PayoutData }) {
  const now = useNow();
  const left = timeLeft(autoApproveAt, now);
  return (
    <div className="space-y-3">
      <div className="rounded-2xl border border-violet-200 bg-violet-50 px-4 py-4 text-violet-900">
        <div className="flex items-center gap-2 font-extrabold">
          <Hourglass className="h-5 w-5 animate-pulse" /> Customer is reviewing
        </div>
        <p className="mt-1 text-sm">They&apos;re walking through your photos room by room. They can approve or flag rooms for a touch-up.</p>
        <div className="mt-3 rounded-xl bg-card/70 px-3 py-2 text-center">
          <div className="text-[11px] font-bold uppercase tracking-wider text-violet-700">Auto-approves in</div>
          <div className="text-2xl font-black tabular-nums">{left ?? "any moment"}</div>
        </div>
      </div>
      <PayoutBreakdown data={payout} label="Pending payout" note="Released on approval" />
    </div>
  );
}

/** completed: final payout summary. */
export function CompletedPayout({ data, baseline }: { data: PayoutData; baseline?: boolean }) {
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 rounded-xl bg-emerald-50 px-3 py-2.5 text-sm font-semibold text-emerald-800">
        <CheckCircle2 className="h-5 w-5 shrink-0" /> Walk-through approved — payout released.
      </div>
      <PayoutBreakdown data={data} />
      <div className="flex items-center gap-2 rounded-xl bg-brand-soft px-3 py-2.5 text-sm font-semibold text-brand-dark">
        <ShieldCheck className="h-5 w-5 shrink-0" />
        {baseline ? "Your After photos are now this home's Baseline." : "Your After photos are on file for this home."}
      </div>
    </div>
  );
}
