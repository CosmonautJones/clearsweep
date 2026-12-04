"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { ChevronRight, CircleCheck, Star } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { ConfirmSheet, Consequence } from "@/components/ops/ConfirmSheet";
import { opsRpc } from "@/components/ops/rpc";
import { Panel } from "@/components/owner/OwnerUI";
import { supabase } from "@/lib/supabase";
import { money } from "@/lib/format";
import { opsErrorMessage } from "@/lib/ops";
import { feeActions, type CancelFeeItem } from "@/lib/payments/receipt";
import { firstName, type RatingsOverview } from "@/lib/thanks";

const shortDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric" }) : "");

/** Full names for a set of profile ids (customers and cleaners). */
function useNames(ids: (string | null)[]) {
  const key = [...new Set(ids.filter(Boolean) as string[])].sort().join(",");
  const [names, setNames] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!key) return;
    let alive = true;
    supabase()
      .from("profiles")
      .select("id, full_name")
      .in("id", key.split(","))
      .then(({ data }) => alive && setNames(Object.fromEntries(((data as { id: string; full_name: string }[]) ?? []).map((p) => [p.id, p.full_name]))));
    return () => {
      alive = false;
    };
  }, [key]);
  return names;
}

const FEE_STATUS: Record<CancelFeeItem["status"], { label: string; tone: string }> = {
  due: { label: "Charging", tone: "text-amber-700" },
  failed: { label: "Declined", tone: "text-danger" },
  checking: { label: "Check in Stripe", tone: "text-danger" },
  not_collected: { label: "Not collected", tone: "text-ink-3" },
};

/**
 * Overview panel (0.8): late-cancellation fees that aren't simply paid. A declined fee can be tried
 * again (after the customer updates their card); any fee that can't have gone through can be waived.
 * Hidden when there are none.
 */
export function CancelFees({ fees, onChanged }: { fees: CancelFeeItem[]; onChanged: () => void }) {
  const names = useNames(fees.map((f) => f.customerId));
  const [waive, setWaive] = useState<CancelFeeItem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (fees.length === 0 && !notice) return null;

  async function retry(f: CancelFeeItem) {
    setBusy(f.jobId);
    setError(null);
    setNotice(null);
    const { error: e } = await opsRpc("owner_retry_cancel_fee", { p_job_id: f.jobId });
    setBusy(null);
    if (e) return setError(opsErrorMessage(e));
    setNotice(`Trying the ${money(f.amount)} fee again.`);
    onChanged();
  }

  return (
    <>
      <Panel title="Late-cancellation fees">
        <p className="-mt-1 mb-2 text-xs text-ink-3">
          From the last 60 days. Fees that were paid aren&apos;t listed. Declined ones aren&apos;t retried on their own.
        </p>
        <ul className="-mx-2 divide-y divide-line">
          {fees.map((f) => {
            const can = feeActions(f);
            const s = FEE_STATUS[f.status];
            return (
              <li key={f.jobId} className="flex min-h-14 items-center gap-3 px-2 py-2">
                <Link href={`/owner/jobs?job=${f.jobId}`} className="flex min-w-0 flex-1 items-center gap-2 rounded-xl hover:bg-surface-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-bold leading-tight">{(f.customerId && names[f.customerId]) || "Customer"}</span>
                    <span className="mt-0.5 block truncate text-xs text-ink-3">
                      {f.cancelledAt ? `Cancelled ${shortDate(f.cancelledAt)}` : "Cancelled"}
                      {f.status === "failed" && f.lastError ? ` · ${f.lastError}` : ""}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block font-black tabular-nums leading-tight">{money(f.amount)}</span>
                    <span className={clsx("whitespace-nowrap text-[11px] font-bold", s.tone)}>{s.label}</span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
                </Link>
                <span className="flex shrink-0 flex-col gap-1">
                  {can.retry && (
                    <Button size="sm" variant="secondary" loading={busy === f.jobId} onClick={() => retry(f)}>
                      Retry
                    </Button>
                  )}
                  {can.waive && (
                    <Button size="sm" variant="secondary" disabled={busy === f.jobId} onClick={() => setWaive(f)}>
                      Waive
                    </Button>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
        <ErrorNote>{error}</ErrorNote>
        {notice && (
          <p role="status" className="mt-3 flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-900">
            <CircleCheck className="mt-0.5 h-4 w-4 shrink-0" /> {notice}
          </p>
        )}
      </Panel>
      <ConfirmSheet
        open={!!waive}
        onClose={() => setWaive(null)}
        title="Waive this fee?"
        confirmLabel="Yes, waive it"
        run={async () => (await opsRpc("owner_waive_cancel_fee", { p_job_id: waive?.jobId })).error}
        onDone={() => {
          setNotice(`Waived${waive ? `: ${money(waive.amount)}` : ""}. The customer's receipt shows it as waived.`);
          setWaive(null);
          onChanged();
        }}
      >
        <p>
          Waiving <b className="text-ink">{waive ? money(waive.amount) : ""}</b> will:
        </p>
        <ul className="space-y-1.5">
          <Consequence>Stop any charge for it. Nothing is taken from their card.</Consequence>
          <Consequence>Show it on their receipt as waived. It can&apos;t be undone.</Consequence>
        </ul>
      </ConfirmSheet>
    </>
  );
}

function StarRow({ value }: { value: number }) {
  return (
    <span className="inline-flex" aria-label={`${value} of 5 stars`}>
      {[1, 2, 3, 4, 5].map((n) => (
        <Star key={n} className={clsx("h-3.5 w-3.5", n <= value ? "fill-amber-400 text-amber-400" : "text-line")} aria-hidden />
      ))}
    </span>
  );
}

/**
 * Overview panel (0.8): how customers rate their cleans, tips to cleaners, and the low ratings with
 * what the customer wrote (cleaners see stars only). Hidden before migration 22 or with no ratings or tips.
 */
export function RatingsPanel({ ratings, tips30d }: { ratings: RatingsOverview | null; tips30d: number | null }) {
  const low = ratings?.low ?? [];
  const names = useNames(low.flatMap((l) => [l.customerId, l.crewId]));
  if (!ratings || (ratings.count === 0 && !tips30d)) return null;

  return (
    <Panel
      title="Ratings & tips"
      action={
        ratings.average != null ? (
          <span className="flex items-center gap-1 text-sm font-black tabular-nums">
            <Star className="h-4 w-4 fill-amber-400 text-amber-400" aria-hidden /> {ratings.average.toFixed(1)}
          </span>
        ) : undefined
      }
    >
      <p className="-mt-1 text-xs text-ink-3">
        {ratings.count} rating{ratings.count === 1 ? "" : "s"} in the last 90 days
        {tips30d ? ` · ${money(tips30d)} tipped to cleaners in the last 30` : ""}
      </p>
      {low.length > 0 && (
        <div className="mt-3 border-t border-line pt-3">
          <p className="text-sm font-extrabold">3 stars or fewer, last 30 days</p>
          <ul className="-mx-2 divide-y divide-line">
            {low.map((l) => (
              <li key={l.jobId}>
                <Link href={`/owner/jobs?job=${l.jobId}`} className="flex min-h-14 items-start gap-3 rounded-xl px-2 py-2 hover:bg-surface-2">
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2">
                      <StarRow value={l.rating} />
                      <span className="truncate text-xs text-ink-3">
                        {(l.customerId && names[l.customerId]) || "Customer"} on {firstName(l.crewId ? names[l.crewId] : null)} · {shortDate(l.createdAt)}
                      </span>
                    </span>
                    {l.comment ? (
                      <span className="mt-1 block text-sm text-ink-2">&ldquo;{l.comment}&rdquo;</span>
                    ) : (
                      <span className="mt-1 block text-xs text-ink-3">No comment</span>
                    )}
                  </span>
                  <ChevronRight className="mt-1 h-4 w-4 shrink-0 text-ink-3" />
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
  );
}
