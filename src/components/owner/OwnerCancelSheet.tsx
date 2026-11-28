"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { BadgeCheck, Check } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { opsRpc } from "@/components/ops/rpc";
import { money } from "@/lib/format";
import { opsErrorMessage } from "@/lib/ops";
import { num, type Job, type OwnerCancelResult } from "@/lib/types";

/** Owner: cancel a clean and decide what happens to the deposit (`owner_cancel_job`). */
export function OwnerCancelSheet({
  job,
  customer,
  open,
  onClose,
  onCancelled,
}: {
  job: Job;
  customer?: string;
  open: boolean;
  onClose: () => void;
  onCancelled: () => void;
}) {
  const [refund, setRefund] = useState<boolean | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<OwnerCancelResult | null>(null);
  // The deposit as it was when the sheet opened: the job row flips to cancelled underneath us.
  const [deposit, setDeposit] = useState(job.deposit_amount);

  useEffect(() => {
    if (!open) return;
    setRefund(null);
    setReason("");
    setError(null);
    setResult(null);
    setDeposit(job.deposit_amount);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const hasDeposit = deposit > 0;
  const ready = !hasDeposit || refund !== null;
  const who = customer ?? "the customer";

  const confirm = async () => {
    if (!ready) return;
    setBusy(true);
    setError(null);
    const { data, error: e } = await opsRpc<OwnerCancelResult>("owner_cancel_job", {
      p_job_id: job.id,
      p_refund: hasDeposit ? refund : true,
      p_reason: reason.trim() || null,
    });
    setBusy(false);
    if (e) return setError(opsErrorMessage(e));
    setResult({ refunded: !!data?.refunded, deposit: num(data?.deposit) });
    onCancelled();
  };

  const choices = [
    { value: true, title: "Refund the deposit", body: `${money(deposit)} goes back to ${who}.` },
    { value: false, title: "Keep the deposit", body: `${money(deposit)} stays with the business.` },
  ];

  return (
    <Sheet
      open={open}
      onClose={busy ? () => {} : onClose}
      title={result ? "Clean cancelled" : "Cancel this clean?"}
      footer={
        result ? (
          <Button size="lg" full onClick={onClose}>
            Done
          </Button>
        ) : (
          <div className="flex gap-2">
            <Button variant="secondary" size="lg" className="shrink-0 px-5 max-[379px]:px-4" disabled={busy} onClick={onClose}>
              Keep it
            </Button>
            <Button variant="danger" size="lg" className="min-w-0 flex-1 px-4 leading-tight" loading={busy} disabled={!ready} onClick={confirm}>
              {!hasDeposit || refund === null ? "Cancel clean" : refund ? "Cancel & refund" : "Cancel & keep deposit"}
            </Button>
          </div>
        )
      }
    >
      {result ? (
        <div className="flex flex-col items-center gap-3 py-6 text-center">
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-surface-2 text-ink-2">
            <BadgeCheck className="h-9 w-9" />
          </span>
          <p className="text-lg font-extrabold">
            {result.deposit <= 0 ? "Nothing was charged" : result.refunded ? `${money(result.deposit)} deposit refunded` : `${money(result.deposit)} deposit kept`}
          </p>
          <p className="max-w-xs text-sm text-ink-3">
            {customer ?? "The customer"} and the assigned cleaner are told the clean is off. It&apos;s recorded under Payments.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          <p className="text-[15px] text-ink-2">
            This takes the clean off the schedule for {who} and any assigned cleaner. It can&apos;t be undone.
          </p>
          {hasDeposit ? (
            <div role="radiogroup" aria-label="What happens to the deposit" className="space-y-2">
              {choices.map((c) => {
                const on = refund === c.value;
                return (
                  <button
                    key={String(c.value)}
                    type="button"
                    role="radio"
                    aria-checked={on}
                    disabled={busy}
                    onClick={() => setRefund(c.value)}
                    className={clsx(
                      "flex w-full items-start gap-3 rounded-2xl border-2 p-3.5 text-left transition active:scale-[0.99]",
                      on ? "border-brand bg-brand-soft" : "border-line bg-white",
                    )}
                  >
                    <span
                      aria-hidden
                      className={clsx(
                        "mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2",
                        on ? "border-brand bg-brand text-white" : "border-line bg-white",
                      )}
                    >
                      {on && <Check className="h-4 w-4" />}
                    </span>
                    <span className="min-w-0">
                      <span className="block font-extrabold">{c.title}</span>
                      <span className="block text-sm text-ink-2">{c.body}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="rounded-xl bg-surface-2 px-3 py-2.5 text-sm text-ink-2">No deposit was paid for this clean, so there&apos;s nothing to refund.</p>
          )}
          {job.credits_redeemed > 0 && <p className="text-sm text-ink-2">The deep-clean credit used on this booking goes back to the customer.</p>}
          <div>
            <label htmlFor="owner-cancel-reason" className="mb-1.5 block text-sm font-bold">
              Reason <span className="font-medium text-ink-3">(optional, the customer can see it)</span>
            </label>
            <textarea
              id="owner-cancel-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              maxLength={300}
              placeholder="Weather, staffing, customer asked by phone…"
              className="w-full resize-none rounded-xl border border-line bg-white px-3 py-2 text-sm outline-none focus:border-brand"
            />
          </div>
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
    </Sheet>
  );
}
