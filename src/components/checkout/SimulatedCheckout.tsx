"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { CheckCircle2, CreditCard, Lock, Receipt } from "lucide-react";
import { Button, ErrorNote, Spinner } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { errMsg, money } from "@/lib/format";
import { num } from "@/lib/types";
import type { Payment } from "@/lib/types";

export interface CheckoutLine { label: string; amount: number; muted?: boolean }

function TestBadge() {
  return (
    <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-amber-800">
      Test mode
    </span>
  );
}

/**
 * Test-mode payment sheet (deposit model). Prefilled test card 4242…; calls onConfirm(cardLast4) and shows a
 * processing → paid animation. Callers pass the itemized quote as `lines` and `total` = amount due now (the deposit).
 */
export function SimulatedCheckout({
  open,
  onClose,
  lines,
  total,
  confirmLabel,
  onConfirm,
}: {
  open: boolean;
  onClose: () => void;
  lines: CheckoutLine[];
  total: number;
  confirmLabel?: string;
  onConfirm: (cardLast4: string) => Promise<void>;
}) {
  const [stage, setStage] = useState<"form" | "processing" | "success">("form");
  const [error, setError] = useState<string | null>(null);

  // Fresh form each time the sheet opens.
  useEffect(() => {
    if (!open) return;
    setStage("form");
    setError(null);
  }, [open]);

  const free = total <= 0;
  const pay = async () => {
    setError(null);
    setStage("processing");
    try {
      await onConfirm("4242");
      setStage("success");
    } catch (e) {
      setError(errMsg(e));
      setStage("form");
    }
  };

  const close = () => {
    if (stage !== "processing") onClose();
  };

  const label = confirmLabel ?? (free ? "Confirm booking" : `Pay deposit ${money(total)}`);

  return (
    <Sheet
      open={open}
      onClose={close}
      title={
        <span className="flex items-center gap-2">
          Checkout <TestBadge />
        </span>
      }
      footer={
        stage === "success" ? (
          <Button size="lg" full onClick={onClose}>
            Done
          </Button>
        ) : (
          <div className="space-y-2">
            <Button size="lg" full loading={stage === "processing"} onClick={pay}>
              {stage === "processing" ? "Processing…" : label}
            </Button>
            <p className="flex items-center justify-center gap-1 text-[11px] text-ink-3">
              <Lock className="h-3 w-3" /> Simulated payment — no real card is charged
            </p>
          </div>
        )
      }
    >
      {stage === "success" ? (
        <div className="flex flex-col items-center gap-3 py-8 text-center">
          <span className="flex h-20 w-20 items-center justify-center rounded-full bg-brand-soft text-brand animate-fade-in">
            <CheckCircle2 className="h-12 w-12" />
          </span>
          <p className="text-xl font-extrabold">{free ? "Booking confirmed" : "Deposit paid"}</p>
          <p className="max-w-xs text-sm text-ink-3">
            {free
              ? "Nothing due today. Any balance is charged on approval or when the review window expires."
              : "Your balance is charged on approval or when the review window expires."}
          </p>
          {!free && (
            <p className="rounded-full bg-surface-2 px-3 py-1 text-xs font-semibold text-ink-2">
              {money(total)} paid · Test Visa •••• 4242
            </p>
          )}
        </div>
      ) : (
        <div className={clsx("space-y-4", stage === "processing" && "pointer-events-none opacity-60")}>
          {/* Order summary */}
          <div className="rounded-2xl border border-line">
            <div className="divide-y divide-line">
              {lines.map((l, i) => (
                <div key={i} className={clsx("flex items-center justify-between gap-3 px-4 py-2.5 text-[15px]", l.muted && "text-ink-3")}>
                  <span className="min-w-0">{l.label}</span>
                  <span className={clsx("shrink-0 whitespace-nowrap tabular-nums", !l.muted && "font-semibold")}>
                    {l.amount < 0 ? `−${money(-l.amount)}` : money(l.amount)}
                  </span>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between rounded-b-2xl bg-surface-2 px-4 py-3">
              <span className="font-bold">Due today</span>
              <span className="text-xl font-extrabold tabular-nums">{money(Math.max(total, 0))}</span>
            </div>
          </div>

          {free ? (
            <p className="text-sm text-ink-2">Nothing is due today.</p>
          ) : (
            <div className="flex items-center gap-3 rounded-xl bg-surface-2 px-4 py-3">
              <CreditCard className="h-5 w-5 text-ink-3" />
              <div>
                <p className="text-sm font-bold">Demo Visa ···· 4242</p>
                <p className="text-xs text-ink-3">This booking uses a simulated payment.</p>
              </div>
            </div>
          )}

          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
    </Sheet>
  );
}

const KIND_LABEL: Record<Payment["kind"], string> = {
  deposit: "Booking deposit",
  balance: "Balance after walk-through",
  refund: "Deposit refunded",
  forfeit: "Deposit kept (late cancellation)",
  adjustment: "Scope adjustment",
  authorization: "Authorized (legacy)",
  capture: "Charged (legacy)",
};
const KIND_STYLE: Record<Payment["kind"], string> = {
  deposit: "bg-sky-100 text-sky-800",
  balance: "bg-brand-soft text-brand-dark",
  refund: "bg-emerald-100 text-emerald-800",
  forfeit: "bg-zinc-200 text-zinc-700",
  adjustment: "bg-orange-100 text-orange-800",
  authorization: "bg-zinc-100 text-zinc-600",
  capture: "bg-zinc-100 text-zinc-600",
};

/**
 * Money that actually moved for a payment row. `forfeit` only records that the deposit already paid was kept
 * (amount = deposit), and legacy `authorization` was a hold — neither changes what the customer paid.
 */
const paidDelta = (p: Payment) => (p.kind === "forfeit" || p.kind === "authorization" ? 0 : p.amount);

/** Receipt list for a job (payments table, live) with a running total paid. */
export function PaymentHistory({ jobId }: { jobId: string }) {
  const [items, setItems] = useState<Payment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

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
  }, [jobId]);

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

  let running = 0;
  const rows = items.map((p) => {
    running = Math.round((running + paidDelta(p)) * 100) / 100;
    return { p, running };
  });
  const totalPaid = running;
  const hasBalance = items.some((p) => p.kind === "balance" || p.kind === "capture");
  const refunded = items.some((p) => p.kind === "refund");
  const kept = items.some((p) => p.kind === "forfeit");
  const footLabel = hasBalance
    ? "Total paid"
    : refunded
      ? "Total paid (after refund)"
      : kept
        ? "Total paid (deposit kept)"
        : "Paid so far · balance after walk-through";

  return (
    <div className="rounded-2xl border border-line/60 bg-white shadow-card">
      <div className="flex items-center justify-between px-4 pb-2 pt-3">
        <p className="flex items-center gap-1.5 font-bold">
          <Receipt className="h-4 w-4 text-ink-3" /> Receipt
        </p>
        <TestBadge />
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
            {rows.map(({ p, running: r }) => (
              <li key={p.id} className="flex items-center gap-3 px-4 py-2.5">
                <div className="min-w-0 flex-1">
                  <span className={clsx("inline-block rounded-full px-2 py-0.5 text-[11px] font-bold", KIND_STYLE[p.kind] ?? "bg-surface-2 text-ink-2")}>
                    {KIND_LABEL[p.kind] ?? p.kind}
                  </span>
                  <p className="mt-0.5 truncate text-xs text-ink-3">
                    {p.method_label ? `${p.method_label} · ` : ""}
                    {new Date(p.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}{" "}
                    {new Date(p.created_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
                  </p>
                </div>
                <div className="text-right">
                  <p className={clsx("font-semibold tabular-nums", paidDelta(p) === 0 && "text-ink-3", p.amount < 0 && "text-emerald-700")}>
                    {p.amount < 0 ? `−${money(-p.amount)}` : `${p.kind === "adjustment" ? "+" : ""}${money(p.amount)}`}
                  </p>
                  <p className="text-[11px] tabular-nums text-ink-3">{paidDelta(p) === 0 ? "no charge" : `paid ${money(r)}`}</p>
                </div>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between rounded-b-2xl bg-surface-2 px-4 py-3">
            <span className="text-sm font-bold">{footLabel}</span>
            <span className="text-lg font-extrabold tabular-nums">{money(totalPaid)}</span>
          </div>
        </>
      )}
    </div>
  );
}
