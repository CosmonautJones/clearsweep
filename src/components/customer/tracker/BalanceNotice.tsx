"use client";

import { useEffect, useState } from "react";
import { CreditCard, Hourglass, TriangleAlert } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card } from "@/components/ui";
import { LazyCardSheet } from "@/components/checkout/lazy";
import { supabase } from "@/lib/supabase";
import { money } from "@/lib/format";
import { balanceOwed, balanceStatus, cardLabel } from "@/lib/payments/receipt";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";
import type { Job } from "@/lib/types";

/**
 * Customer's view of a balance Stripe hasn't collected: a quiet line while the charge is on its way,
 * and a clear card with "Update card and retry" when it failed. Renders nothing in simulated mode
 * (those jobs never have a `balance_status`).
 */
export function BalanceNotice({ job }: { job: Job }) {
  const { profile, refreshProfile } = useAuth();
  const mode = usePaymentsMode();
  const status = balanceStatus(job);
  const failed = status === "failed";
  const [open, setOpen] = useState(false);
  const [queued, setQueued] = useState(false);
  const [reason, setReason] = useState<string | null>(null);

  // Why the bank said no (the payment row carries Stripe's sentence). Best effort.
  useEffect(() => {
    if (!failed) return setReason(null);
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
        () => {},
      );
    return () => {
      alive = false;
    };
  }, [failed, job.id, job.updated_at]);

  // A retry that fails again comes back as `failed` with a newer row: show the card again.
  useEffect(() => {
    if (status !== "failed") setQueued(false);
  }, [status]);

  const amount = balanceOwed(job);
  const card = cardLabel(profile?.card_brand, profile?.card_last4);
  // One sheet in one place, so its "Card saved" screen survives the status changing underneath it.
  const sheet = mode === "stripe" && open && (
    <LazyCardSheet
      open={open}
      onClose={() => setOpen(false)}
      current={card}
      retry={{ jobId: job.id, amount }}
      onSaved={() => {
        setQueued(true);
        void refreshProfile();
      }}
    />
  );
  const shown = job.status !== "cancelled" && (status === "failed" || status === "due");

  return (
    <>
      {!shown ? null : status === "due" || queued ? (
        <Card className="flex items-start gap-3 p-4">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-surface-2 text-ink-2">
            <Hourglass className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="font-extrabold">Charging your balance</p>
            <p role="status" className="text-sm text-ink-2">
              {money(amount)} is being charged to {card ?? "your card on file"}. We&apos;ll notify you when it&apos;s paid.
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
                The {money(amount)} balance for this clean wasn&apos;t paid{card ? ` with ${card}` : ""}.
                {reason ? ` Your bank said: “${reason}”` : ""}
              </p>
            </div>
          </div>
          {mode === "stripe" ? (
            <Button full className="whitespace-nowrap px-3" onClick={() => setOpen(true)}>
              <CreditCard className="h-4 w-4 shrink-0" /> Update card and retry
            </Button>
          ) : (
            <p className="text-sm text-ink-3">Card updates are being set up. Message BrightClean to settle this balance.</p>
          )}
        </Card>
      )}
      {sheet}
    </>
  );
}
