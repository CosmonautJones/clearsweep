"use client";

import clsx from "clsx";
import { useEffect, useState } from "react";
import { BadgeCheck, CircleAlert } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { supabase } from "@/lib/supabase";
import { errMsg, money } from "@/lib/format";
import { num, type Job } from "@/lib/types";
import { cancelOutcome } from "@/lib/fees";

export { cancelOutcome };

interface CancelResult {
  refunded: boolean;
  deposit: number;
  hours_before: number;
  cancel_free_hours: number;
  /** 0.8: what was charged on top of the kept deposit (0 when nothing, or on an older database). */
  late_fee?: number;
  credit_forfeited?: boolean;
}

function hoursText(h: number) {
  if (h <= 0) return "after the arrival window started";
  if (h < 1) return "less than an hour";
  if (h < 48) return `${Math.floor(h)} h`;
  return `${Math.floor(h / 24)} days`;
}

/** Confirm sheet for cancel_job; states the exact refund / forfeit outcome before the customer commits. */
export function CancelSheet({ job, open, onClose, onCancelled }: { job: Job; open: boolean; onClose: () => void; onCancelled: () => void }) {
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<CancelResult | null>(null);
  const [serverRefund, setServerRefund] = useState<boolean | null>(null);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    setServerRefund(null);
    setError(null);
  }, [open]);

  const o = cancelOutcome(job, now);

  const refund = serverRefund ?? o.refund;

  const confirm = async () => {
    setBusy(true);
    setError(null);
    const { data, error: e } = await supabase().rpc("confirm_cancellation", { p_job_id: job.id, p_reason: reason.trim() || null, p_expect_refund: refund });
    setBusy(false);
    if (e?.code === "CS002") {
      setNow(Date.now());
      setServerRefund(e.details === "true");
    }
    if (e || !data) return setError(errMsg(e ?? "Couldn't cancel"));
    onCancelled();
    const r = data as CancelResult;
    setResult({ ...r, deposit: num(r.deposit), hours_before: num(r.hours_before), cancel_free_hours: num(r.cancel_free_hours), late_fee: num(r.late_fee ?? 0) });
  };

  return (
    <Sheet
      open={open}
      disableClose={busy}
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
            <Button
              variant="danger"
              size="lg"
              className={clsx("min-w-0 flex-1 px-4 leading-tight", (refund || (o.deposit <= 0 && o.extraFee <= 0)) && "whitespace-nowrap")}
              loading={busy}
              onClick={confirm}
            >
              {refund || (o.deposit <= 0 && o.extraFee <= 0)
                ? "Cancel clean"
                : o.extraFee > 0
                  ? `Cancel & pay ${money(o.fee)} fee`
                  : `Cancel & forfeit ${money(o.deposit)}`}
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
            {result.refunded && result.deposit > 0
              ? `${money(result.deposit)} deposit refunded`
              : (result.late_fee ?? 0) > 0
                ? result.deposit > 0
                  ? `${money(result.deposit)} deposit kept + ${money(result.late_fee ?? 0)} fee`
                  : `${money(result.late_fee ?? 0)} late-cancellation fee`
                : result.deposit <= 0 || result.refunded
                  ? "Nothing was charged"
                  : `${money(result.deposit)} deposit kept`}
          </p>
          <p className="max-w-xs text-sm text-ink-3">
            {result.hours_before <= 0
              ? `Cancelled after the arrival window started (${result.cancel_free_hours} h free-cancellation window).`
              : `Cancelled ${hoursText(result.hours_before)} before the start (${result.cancel_free_hours} h free-cancellation window).`}
          </p>
          {result.credit_forfeited && (
            <p className="max-w-xs text-xs font-semibold text-red-700">
              Your redeemed deep-clean credit was forfeited due to late cancellation.
            </p>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {!refund && o.extraFee > 0 ? (
            <Outcome title={`A ${money(o.fee)} late-cancellation fee applies`}>
              Your clean starts in {hoursText(Math.max(0, o.hoursBefore))}. Cancellations within {o.freeHours} h of the
              start cost the fee you agreed to at booking, since the crew has already reserved the time.
              {o.fee > o.extraFee
                ? ` Your ${money(o.fee - o.extraFee)} deposit counts toward it; the other ${money(o.extraFee)} is charged to your card.`
                : " It is charged to your card on file."}
            </Outcome>
          ) : o.deposit <= 0 ? (
            <Outcome good title="Nothing to refund">No deposit was paid for this clean.</Outcome>
          ) : refund ? (
            <Outcome good title={`Your ${money(o.deposit)} deposit is refunded`}>
              Your clean starts in {hoursText(o.hoursBefore)}, which is outside the {o.freeHours} h window, so you get the
              full deposit back.
            </Outcome>
          ) : (
            <Outcome title={`Your ${money(o.deposit)} deposit is kept`}>
              Your clean starts in {hoursText(Math.max(0, o.hoursBefore))}. Cancellations within {o.freeHours} h of the
              start keep the deposit, since the crew has already reserved the time.
            </Outcome>
          )}
          {job.credits_redeemed > 0 && (
            <p className={clsx("text-sm font-semibold", refund ? "text-emerald-700" : "text-red-700")}>
              {refund
                ? "The deep-clean credit you used goes back to your balance."
                : "Because this is inside the free cancellation window, your redeemed deep-clean credit will be forfeited."}
            </p>
          )}
          <div>
            <label htmlFor="cancel-reason" className="mb-1.5 block text-sm font-bold">
              Reason <span className="font-medium text-ink-3">(optional)</span>
            </label>
            <textarea
              id="cancel-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={2}
              maxLength={300}
              placeholder="Plans changed, found another time…"
              className="w-full resize-none rounded-xl border border-line bg-card px-3 py-2 text-sm outline-none focus:border-brand"
            />
          </div>
          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
    </Sheet>
  );
}

function Outcome({ good, title, children }: { good?: boolean; title: string; children: React.ReactNode }) {
  return (
    <div className={good ? "rounded-2xl bg-emerald-50 p-4 text-emerald-900" : "rounded-2xl bg-red-50 p-4 text-red-900"}>
      <p className="flex items-center gap-2 font-extrabold">
        {good ? <BadgeCheck className="h-5 w-5" /> : <CircleAlert className="h-5 w-5" />} {title}
      </p>
      <p className="mt-1 text-sm">{children}</p>
    </div>
  );
}
