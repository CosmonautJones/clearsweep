"use client";

import { useRouter } from "next/navigation";
import { Award, PartyPopper, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { duration, money } from "@/lib/format";
import { Stat } from "./CrewUI";

export interface PayoutData {
  payout: number;
  price: number;
  /** Minutes on the job (null if unknown). */
  mins: number | null;
  reward: string;
  baselineLocked: boolean;
}

/** Payout breakdown block (used inline on completed jobs and inside the celebration sheet). */
export function PayoutBreakdown({ data }: { data: PayoutData }) {
  const RewardIcon = data.baselineLocked ? ShieldCheck : Award;
  return (
    <div className="space-y-3">
      <div className="rounded-2xl bg-brand px-4 py-5 text-center text-white">
        <div className="text-xs font-bold uppercase tracking-widest text-white/70">You earned</div>
        <div className="mt-1 text-5xl font-black tracking-tight">{money(data.payout)}</div>
        <div className="mt-1 text-xs text-white/80">Simulated payout · demo mode</div>
      </div>
      <div className="grid grid-cols-2 gap-2">
        <Stat label="Job price" value={money(data.price)} />
        <Stat label="Time on job" value={data.mins == null ? "—" : duration(Math.max(1, data.mins))} />
      </div>
      <div className="flex items-center gap-2 rounded-xl bg-brand-soft px-3 py-2.5 text-sm font-semibold text-brand-dark">
        <RewardIcon className="h-5 w-5 shrink-0" />
        {data.reward}
      </div>
    </div>
  );
}

/** Celebration sheet shown right after complete_job succeeds. */
export function CompletionSheet({ data, onClose }: { data: PayoutData | null; onClose: () => void }) {
  const router = useRouter();
  return (
    <Sheet
      open={!!data}
      onClose={onClose}
      title={
        <span className="flex items-center gap-2">
          <PartyPopper className="h-5 w-5 text-brand" /> Job complete!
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
        <div className="pb-2">
          <p className="mb-3 text-sm text-ink-3">
            Every room is photo-documented. The customer can see your before &amp; after shots now.
          </p>
          <PayoutBreakdown data={data} />
        </div>
      )}
    </Sheet>
  );
}
