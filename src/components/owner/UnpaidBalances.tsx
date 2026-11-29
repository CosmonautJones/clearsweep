"use client";

import { useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { ChevronRight, CircleCheck } from "lucide-react";
import { Button } from "@/components/ui";
import { ConfirmSheet, Consequence } from "@/components/ops/ConfirmSheet";
import { opsRpc } from "@/components/ops/rpc";
import { Panel } from "@/components/owner/OwnerUI";
import { useUnpaid } from "@/components/owner/data";
import { money } from "@/lib/format";
import { STILL_WITH_STRIPE, unpaidSummary, type DetachedItem, type ForfeitItem, type UnpaidItem } from "@/lib/payments/receipt";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";

/**
 * Overview panel: balances (and plan-visit deposits) the card on file hasn't paid. Each row opens the
 * job, where the owner can retry the charge or mark it paid offline. Hidden where there is nothing
 * to collect by card: simulated payments, or a database from before the payments migration.
 */
export function UnpaidBalances({
  reported,
  detached = [],
  forfeits = [],
  onChanged,
}: {
  reported: UnpaidItem[] | null | undefined;
  detached?: DetachedItem[];
  forfeits?: ForfeitItem[];
  onChanged?: () => void;
}) {
  const mode = usePaymentsMode();
  const { items, names } = useUnpaid(reported, forfeits.map((f) => f.customerId));
  const [writeOff, setWriteOff] = useState<DetachedItem | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (!items) return null;
  if (items.length === 0 && detached.length === 0 && forfeits.length === 0 && mode !== "stripe") return null;
  const sum = unpaidSummary(items);

  return (
    <>
    <Panel
      title="Unpaid balances"
      action={
        items.length > 0 ? (
          <span className="whitespace-nowrap text-sm font-black tabular-nums" aria-label={`${money(sum.total)} unpaid in total`}>
            {money(sum.total)}
          </span>
        ) : undefined
      }
    >
      {items.length === 0 ? (
        <p className="flex items-center gap-2 text-sm text-ink-2">
          <CircleCheck className="h-4 w-4 shrink-0 text-emerald-600" /> Every balance has been paid.
        </p>
      ) : (
        <>
          <p className="-mt-1 mb-2 text-xs text-ink-3">
            {sum.count} clean{sum.count === 1 ? "" : "s"}
            {sum.failed > 0 ? ` · ${sum.failed} failed and need${sum.failed === 1 ? "s" : ""} you` : " · charging automatically"}
          </p>
          <ul className="-mx-2 divide-y divide-line">
            {items.map((i) => (
              <li key={`${i.jobId}-${i.kind}`}>
                <Link href={`/owner/jobs?job=${i.jobId}`} className="flex min-h-14 items-center gap-3 rounded-xl px-2 py-2 hover:bg-surface-2 active:bg-surface-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-bold leading-tight">{(i.customerId && names[i.customerId]) || "Customer"}</span>
                    <span className="mt-0.5 block truncate text-xs text-ink-3">
                      {i.kind === "deposit" ? "Plan visit deposit" : "Balance"}
                      {i.outcomeUnknown ? " · may have been charged" : i.lastError ? ` · ${i.lastError}` : ""}
                    </span>
                  </span>
                  <span className="shrink-0 text-right">
                    <span className="block font-black tabular-nums leading-tight">{money(i.amount)}</span>
                    <span className={clsx("whitespace-nowrap text-[11px] font-bold", i.status === "failed" ? "text-danger" : "text-amber-700")}>
                      {i.outcomeUnknown ? "Check in Stripe" : i.status === "failed" ? "Failed" : "Due"}
                    </span>
                  </span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
                </Link>
              </li>
            ))}
          </ul>
        </>
      )}
      {notice && (
        <p role="status" className="mt-3 flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-900">
          <CircleCheck className="mt-0.5 h-4 w-4 shrink-0" /> {notice}
        </p>
      )}

      {detached.length > 0 && (
        <div className="mt-4 border-t border-line pt-3">
          <p className="text-sm font-extrabold">Owed by deleted accounts</p>
          <p className="mb-1 text-xs text-ink-3">
            These customers closed their accounts, so nothing more can be charged from here. Write an amount off once it&apos;s dealt with. Don&apos;t
            refund in Stripe by hand: refunds that are owed are sent automatically.
          </p>
          <ul className="divide-y divide-line">
            {detached.map((d) => (
              <li key={d.taskId} className="flex min-h-14 items-center gap-3 py-2">
                <span className="min-w-0 flex-1">
                  <span className="block font-black tabular-nums leading-tight">{money(d.amount)}</span>
                  <span className="mt-0.5 block text-xs text-ink-3">
                    {d.kind === "refund" ? "Refund owed to them" : d.kind === "deposit" ? "Plan visit deposit" : "Balance"}
                    {d.outcomeUnknown ? " · may have been charged: check Stripe first" : d.lastError ? ` · ${d.lastError}` : ""}
                  </span>
                  {!d.canWriteOff && <span id={`still-${d.taskId}`} className="mt-0.5 block text-xs font-semibold text-amber-700">{STILL_WITH_STRIPE}</span>}
                </span>
                <Button
                  variant="secondary"
                  className="shrink-0 px-4"
                  disabled={!d.canWriteOff}
                  aria-describedby={d.canWriteOff ? undefined : `still-${d.taskId}`}
                  onClick={() => setWriteOff(d)}
                >
                  Write off
                </Button>
              </li>
            ))}
          </ul>
        </div>
      )}

      {forfeits.length > 0 && (
        <div className="mt-4 border-t border-line pt-3">
          <p className="text-sm font-extrabold">Cancellation fees not collected</p>
          <p className="mb-1 text-xs text-ink-3">
            Late cancellations and no-shows on plan visits whose deposit hadn&apos;t been paid yet, so there was nothing to keep. Nothing will be charged
            automatically.
          </p>
          <ul className="divide-y divide-line">
            {forfeits.map((f) => (
              <li key={f.jobId}>
                <Link href={`/owner/jobs?job=${f.jobId}`} className="-mx-2 flex min-h-14 items-center gap-3 rounded-xl px-2 py-2 hover:bg-surface-2 active:bg-surface-2">
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-[15px] font-bold leading-tight">{(f.customerId && names[f.customerId]) || "Customer"}</span>
                    <span className="mt-0.5 block truncate text-xs text-ink-3">
                      {f.cancelledAt ? `Cancelled ${new Date(f.cancelledAt).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : "Cancelled"}
                      {f.reason ? ` · ${f.reason}` : ""}
                    </span>
                  </span>
                  <span className="shrink-0 font-black tabular-nums text-ink-3">{money(f.amount)}</span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Panel>
    <ConfirmSheet
      open={!!writeOff}
      onClose={() => setWriteOff(null)}
      title="Write this off?"
      confirmLabel="Yes, write it off"
      danger
      run={async () => (await opsRpc("owner_write_off_payment", { p_task_id: writeOff?.taskId })).error}
      onDone={() => {
        setNotice(`Written off${writeOff ? `: ${money(writeOff.amount)}` : ""}. It's off this list.`);
        setWriteOff(null);
        onChanged?.();
      }}
    >
      <p>
        Writing off <b className="text-ink">{writeOff ? money(writeOff.amount) : ""}</b> will:
      </p>
      <ul className="space-y-1.5">
        <Consequence>Take it off this list for good. It can&apos;t be undone.</Consequence>
        <Consequence>Not charge or refund anyone: no money moves.</Consequence>
        {writeOff?.outcomeUnknown && <Consequence>Leave Stripe as it is. Check there first: this charge may have gone through.</Consequence>}
      </ul>
    </ConfirmSheet>
    </>
  );
}
