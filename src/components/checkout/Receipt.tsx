"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { Receipt } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, ErrorNote, Spinner } from "@/components/ui";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { errMsg, money } from "@/lib/format";
import { buildReceipt, isChecking, isNotMoney, isPaidOffline, notesByPayment, refundedLabel, statusOf, type ReceiptTone } from "@/lib/payments/receipt";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";
import { num } from "@/lib/types";
import type { Payment } from "@/lib/types";
import { PaymentsTag } from "./ModeTag";

const KIND_LABEL: Record<Payment["kind"], string> = {
  deposit: "Booking deposit",
  balance: "Balance after walk-through",
  refund: "Deposit refunded",
  forfeit: "Deposit kept (late cancellation)",
  adjustment: "Scope adjustment",
  authorization: "Authorized (legacy)",
  capture: "Charged (legacy)",
  tip: "Tip for your cleaner",
  cancel_fee: "Late-cancellation fee",
};
const KIND_STYLE: Record<Payment["kind"], string> = {
  deposit: "bg-sky-100 text-sky-800",
  balance: "bg-brand-soft text-brand-dark",
  refund: "bg-emerald-100 text-emerald-800",
  forfeit: "bg-zinc-200 text-zinc-700",
  adjustment: "bg-orange-100 text-orange-800",
  authorization: "bg-zinc-100 text-zinc-600",
  capture: "bg-zinc-100 text-zinc-600",
  tip: "bg-emerald-100 text-emerald-800",
  cancel_fee: "bg-amber-100 text-amber-800",
};
const TONE: Record<ReceiptTone, string> = {
  good: "text-emerald-700",
  warn: "text-amber-700",
  bad: "text-danger",
  muted: "text-ink-3",
};

function kindLabel(p: Payment): string {
  if (isPaidOffline(p)) return "Balance paid offline";
  // Amounts too small to charge, and cancellation fees that were never taken: the database names them.
  if (isNotMoney(p) && p.kind === "cancel_fee") return `Late-cancellation fee · ${/^waived/i.test(p.method_label ?? "") ? "waived" : "not collected"}`;
  if (isNotMoney(p) && p.method_label) return p.method_label;
  // A refund that hasn't landed yet isn't "refunded".
  if (p.kind === "refund" && statusOf(p) !== "refunded" && statusOf(p) !== "succeeded") return "Deposit refund";
  return KIND_LABEL[p.kind] ?? p.kind;
}

/** Receipt list for a job (payments table, live) with a running total paid. */
export function PaymentHistory({ jobId }: { jobId: string }) {
  const mode = usePaymentsMode();
  const [items, setItems] = useState<Payment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // The owner's own notes on payments recorded by hand. Owner-only by design; nobody else asks.
  const [notes, setNotes] = useState<Record<string, string>>({});
  const { profile } = useAuth();
  const isOwner = profile?.role === "owner";

  const load = useCallback(async () => {
    if (!jobId) return;
    const { data, error: e } = await supabase()
      .from("payments")
      .select("*")
      .eq("job_id", jobId)
      .order("created_at", { ascending: true });
    if (e) setError(errMsg(e));
    else {
      setError(null);
      setItems(((data as Payment[]) ?? []).map((p) => ({ ...p, amount: num(p.amount) })));
    }
    setLoading(false);
    if (isOwner) {
      // Missing on older databases, refused for anyone else: then there are simply no notes.
      const res = await supabase().rpc("owner_payment_notes", { p_job_id: jobId }).then((r) => r, () => null);
      setNotes(res && !res.error ? notesByPayment(res.data) : {});
    }
  }, [jobId, isOwner]);

  useEffect(() => {
    load();
  }, [load]);

  // payments is in the realtime publication; jobs too (status flips land in the same transaction).
  useRealtime(
    jobId
      ? [
          { table: "payments", filter: `job_id=eq.${jobId}` },
          { table: "jobs", filter: `id=eq.${jobId}` },
        ]
      : [],
    () => load(),
    [jobId, load],
  );

  const { rows, totalPaid, footLabel, refundedTotal } = buildReceipt(items);
  // Real payments have states worth naming on every row; simulated ones always just succeed.
  const showStatus = mode === "stripe" || items.some((p) => statusOf(p) !== "succeeded");

  // Cleaners can't read the payment rows of card-paid jobs (by design): nothing to show, not an empty receipt.
  if (profile?.role === "crew" && !loading && items.length === 0) return null;

  return (
    <div className="rounded-2xl border border-line/60 bg-white shadow-card">
      <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3">
        <p className="flex items-center gap-1.5 font-bold">
          <Receipt className="h-4 w-4 text-ink-3" /> Receipt
        </p>
        <PaymentsTag mode={mode} />
      </div>
      <ErrorNote>{error}</ErrorNote>
      {loading ? (
        <div className="flex justify-center py-4">
          <Spinner className="h-5 w-5" />
        </div>
      ) : error && !items.length ? (
        <Button variant="secondary" onClick={load}>Retry receipt</Button>
      ) : items.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-ink-3">{error ?? "No payments yet."}</p>
      ) : (
        <>
          <ul className="divide-y divide-line">
            {rows.map(({ p, counted, running: r, status }) => {
              const s = statusOf(p);
              const live = s === "succeeded" || s === "refunded";
              return (
                <li key={p.id} className="flex items-center gap-3 px-4 py-2.5">
                  <div className="min-w-0 flex-1">
                    <span className={clsx("inline-block rounded-full px-2 py-0.5 text-[11px] font-bold", KIND_STYLE[p.kind] ?? "bg-surface-2 text-ink-2")}>
                      {kindLabel(p)}
                    </span>
                    <p className="mt-0.5 truncate text-xs text-ink-3">
                      {p.method_label && !isNotMoney(p) ? `${p.method_label} · ` : ""}
                      {new Date(p.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}{" "}
                      {new Date(p.created_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
                    </p>
                    {isOwner && notes[p.id] && <p className="mt-0.5 break-words text-xs text-ink-2">Your note: “{notes[p.id]}”</p>}
                    {s === "failed" && !isChecking(p) && p.failure_message && <p className="mt-0.5 break-words text-xs text-danger">{p.failure_message}</p>}
                  </div>
                  <div className="shrink-0 text-right">
                    <p
                      className={clsx(
                        "font-semibold tabular-nums",
                        (counted === 0 || !live) && "text-ink-3",
                        (s === "failed" && !isChecking(p)) || (s === "cancelled" && !isNotMoney(p)) ? "line-through" : p.amount < 0 && live && "text-emerald-700",
                        s === "refunded" && "text-emerald-700!",
                      )}
                    >
                      {p.amount < 0 ? `−${money(-p.amount)}` : `${p.kind === "adjustment" && !isPaidOffline(p) ? "+" : ""}${money(p.amount)}`}
                    </p>
                    {showStatus ? (
                      <p className={clsx("text-[11px] font-bold", TONE[status.tone])}>{status.text}</p>
                    ) : (
                      <p className="text-[11px] tabular-nums text-ink-3">{counted === 0 ? "no charge" : `paid ${money(r)}`}</p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          <div className="rounded-b-2xl bg-surface-2 px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <span className="min-w-0 text-sm font-bold">{footLabel}</span>
              <span className="shrink-0 text-lg font-extrabold tabular-nums">{money(totalPaid)}</span>
            </div>
            {refundedTotal > 0 && (
              <div className="mt-1 flex items-center justify-between gap-3 text-emerald-700">
                <span className="min-w-0 text-sm font-bold">{refundedLabel(profile?.role)}</span>
                <span className="shrink-0 text-lg font-extrabold tabular-nums">−{money(refundedTotal)}</span>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
