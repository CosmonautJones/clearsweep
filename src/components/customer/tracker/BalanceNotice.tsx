"use client";

import { useEffect, useState } from "react";
import { CreditCard, Hourglass, SearchCheck, TriangleAlert } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card } from "@/components/ui";
import { LazyCardSheet } from "@/components/checkout/lazy";
import { supabase } from "@/lib/supabase";
import { money } from "@/lib/format";
import { cardLabel, isCheckingMessage, owedNotice, owedOnJob, owedWords } from "@/lib/payments/receipt";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";
import type { Job } from "@/lib/types";

/**
 * Customer's view of a charge Stripe hasn't collected on this clean: its balance, or the deposit of
 * a scheduled plan visit. A quiet line while the charge is on its way; "We're checking your payment"
 * when the bank gave no clear answer (no retry: it could charge twice); a clear card with
 * "Update card and retry" when it was declined. Renders nothing in simulated mode (those jobs never
 * have a `balance_status` / `deposit_status`).
 */
export function BalanceNotice({ job }: { job: Job }) {
  const { profile, refreshProfile } = useAuth();
  const mode = usePaymentsMode();
  const owed = owedOnJob(job);
  const failed = owed?.status === "failed";
  const [open, setOpen] = useState(false);
  const [retryQueued, setRetryQueued] = useState(false);
  // The newest failed attempt's message: Stripe's sentence for a decline, or the "checking" marker.
  const [reason, setReason] = useState<string | null | undefined>(undefined);
  // Failed late-cancellation fee on a cancelled job (allows customer self-retry after updating card).
  const [failedFee, setFailedFee] = useState<{ amount: number; reason: string | null } | null>(null);

  useEffect(() => {
    if (job.status !== "cancelled") {
      setFailedFee(null);
      return;
    }
    let alive = true;
    supabase()
      .from("payments")
      .select("amount, failure_message, status, created_at")
      .eq("job_id", job.id)
      .eq("kind", "cancel_fee")
      .order("created_at", { ascending: false })
      .limit(1)
      .then(
        ({ data }) => {
          if (!alive) return;
          const row = (data as { amount?: number; failure_message?: string | null; status?: string }[] | null)?.[0];
          if (row && row.status === "failed" && !isCheckingMessage(row.failure_message)) {
            setFailedFee({ amount: Math.abs(Number(row.amount) || 0), reason: (row.failure_message ?? "").trim() || null });
          } else {
            setFailedFee(null);
          }
        },
        () => alive && setFailedFee(null),
      );
    return () => {
      alive = false;
    };
  }, [job.id, job.status, job.updated_at]);

  useEffect(() => {
    if (!failed) return setReason(undefined);
    let alive = true;
    supabase()
      .from("payments")
      .select("failure_message, created_at")
      .eq("job_id", job.id)
      .eq("status", "failed")
      .order("created_at", { ascending: false })
      .limit(1)
      .then(
        ({ data }) => alive && setReason(((data as { failure_message?: string | null }[] | null)?.[0]?.failure_message ?? "").trim() || null),
        () => alive && setReason(null),
      );
    return () => {
      alive = false;
    };
  }, [failed, job.id, job.updated_at]);

  // A retry that fails again comes back as `failed` on a newer job row: show the card again.
  useEffect(() => {
    setRetryQueued(false);
  }, [owed?.status, job.updated_at]);

  const checking = isCheckingMessage(reason);
  const feeActive = job.status === "cancelled" && !!failedFee && failedFee.amount > 0;
  const notice = feeActive ? (retryQueued ? "charging" : "failed") : owedNotice({ cancelled: job.status === "cancelled", owed, checking, retryQueued });
  const amount = feeActive ? failedFee.amount : (owed?.amount ?? 0);
  const what = feeActive ? "late-cancellation fee" : owedWords(owed?.kind ?? "balance");
  const displayReason = feeActive ? failedFee.reason : reason;
  const card = cardLabel(profile?.card_brand, profile?.card_last4);
  // One sheet in one place, so its result screen survives the status changing underneath it.
  const sheet = mode === "stripe" && open && (
    <LazyCardSheet
      open={open}
      onClose={() => setOpen(false)}
      current={card}
      retry={{ jobId: job.id, amount, what }}
      onSaved={({ retryQueued: queued }) => {
        // "Charging…" only when the server really accepted the retry.
        setRetryQueued(queued);
        void refreshProfile();
      }}
    />
  );

  return (
    <>
      {notice === "none" || (notice === "failed" && !feeActive && reason === undefined) ? null : notice === "charging" ? (
        <Card className="flex items-start gap-3 p-4">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 text-ink-2">
            <Hourglass className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="font-extrabold">Charging your {feeActive ? "late-cancellation fee" : owed?.kind === "deposit" ? "deposit" : "balance"}</p>
            <p role="status" className="text-sm text-ink-2">
              The {money(amount)} {what} is being charged to {card ?? "your card on file"}. We&apos;ll notify you when it&apos;s paid.
            </p>
          </div>
        </Card>
      ) : notice === "checking" ? (
        <Card className="flex items-start gap-3 p-4">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700">
            <SearchCheck className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="font-extrabold">We&apos;re checking your payment</p>
            <p role="status" className="text-sm text-ink-2">
              We tried to charge the {money(amount)} {what} to {card ?? "your card on file"} but didn&apos;t get a clear answer from the bank.
              BrightClean is checking and will let you know. You don&apos;t need to do anything, and you won&apos;t be charged twice.
            </p>
          </div>
        </Card>
      ) : (
        <Card role="alert" className="space-y-3 border-2 border-danger/40 p-4">
          <div className="flex items-start gap-3">
            <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-red-100 text-danger">
              <TriangleAlert className="h-5 w-5" />
            </span>
            <div className="min-w-0">
              <p className="font-extrabold">We couldn&apos;t charge your card</p>
              <p className="text-sm text-ink-2">
                The {money(amount)} {what} wasn&apos;t paid{card ? ` with ${card}` : ""}.
                {displayReason ? ` Your bank said: “${displayReason}”` : ""}
              </p>
            </div>
          </div>
          {mode === "stripe" ? (
            <Button full className="whitespace-nowrap px-3" onClick={() => setOpen(true)}>
              <CreditCard className="h-4 w-4 shrink-0" /> Update card and retry
            </Button>
          ) : (
            <p className="text-sm text-ink-3">Card updates are being set up. Message BrightClean to settle this.</p>
          )}
        </Card>
      )}
      {sheet}
    </>
  );
}
