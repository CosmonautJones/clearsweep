"use client";

import Link from "next/link";
import clsx from "clsx";
import { ChevronRight, CircleCheck } from "lucide-react";
import { Panel } from "@/components/owner/OwnerUI";
import { useUnpaid } from "@/components/owner/data";
import { money } from "@/lib/format";
import { unpaidSummary, type UnpaidItem } from "@/lib/payments/receipt";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";

/**
 * Overview panel: balances (and plan-visit deposits) the card on file hasn't paid. Each row opens the
 * job, where the owner can retry the charge or mark it paid offline. Hidden where there is nothing
 * to collect by card: simulated payments, or a database from before the payments migration.
 */
export function UnpaidBalances({ reported }: { reported: UnpaidItem[] | null | undefined }) {
  const mode = usePaymentsMode();
  const { items, names } = useUnpaid(reported);
  if (!items) return null;
  if (items.length === 0 && mode !== "stripe") return null;
  const sum = unpaidSummary(items);

  return (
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
    </Panel>
  );
}
