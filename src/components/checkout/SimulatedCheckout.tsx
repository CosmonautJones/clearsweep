"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { CheckCircle2, CreditCard, Lock, Receipt, ShieldCheck } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, ErrorNote, Spinner } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { errMsg, money } from "@/lib/format";
import { num } from "@/lib/types";
import type { Payment } from "@/lib/types";

export interface CheckoutLine { label: string; amount: number; muted?: boolean }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const digits = (s: string) => s.replace(/\D/g, "");
const fmtCard = (s: string) => digits(s).slice(0, 19).replace(/(\d{4})(?=\d)/g, "$1 ");
const fmtExp = (s: string) => {
  const d = digits(s).slice(0, 4);
  return d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
};

function TestBadge() {
  return (
    <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wider text-amber-800">
      Test mode
    </span>
  );
}

/** Test-mode payment sheet. Prefilled test card 4242…; calls onConfirm(cardLast4) and shows a processing → authorized animation. */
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
  const { profile } = useAuth();
  const [stage, setStage] = useState<"form" | "processing" | "success">("form");
  const [card, setCard] = useState("4242 4242 4242 4242");
  const [exp, setExp] = useState("12/29");
  const [cvc, setCvc] = useState("123");
  const [name, setName] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Fresh form each time the sheet opens.
  useEffect(() => {
    if (!open) return;
    setStage("form");
    setError(null);
    setName((n) => n || profile?.full_name || "");
  }, [open, profile?.full_name]);

  const free = total <= 0;
  const cardDigits = digits(card);
  const valid =
    cardDigits.length >= 13 &&
    /^(0[1-9]|1[0-2])\/\d{2}$/.test(exp) &&
    /^\d{3,4}$/.test(cvc) &&
    name.trim().length > 0;

  const pay = async () => {
    if (!valid) {
      setError("Check the card details");
      return;
    }
    setError(null);
    setStage("processing");
    try {
      await sleep(1200);
      await onConfirm(cardDigits.slice(-4));
      setStage("success");
    } catch (e) {
      setError(errMsg(e));
      setStage("form");
    }
  };

  const close = () => {
    if (stage !== "processing") onClose();
  };

  const label = confirmLabel ?? (free ? "Confirm free clean" : `Authorize ${money(total)}`);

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
            <Button size="lg" full loading={stage === "processing"} disabled={!valid} onClick={pay}>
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
          <p className="text-xl font-extrabold">{free ? "Free clean confirmed" : "Payment authorized"}</p>
          <p className="max-w-xs text-sm text-ink-3">
            {free
              ? "Your Clean Credits covered this one — nothing to pay."
              : "Payment authorized — you won't be charged until the job is complete."}
          </p>
          {!free && (
            <p className="rounded-full bg-surface-2 px-3 py-1 text-xs font-semibold text-ink-2">
              {money(total)} hold · Test Visa •••• {cardDigits.slice(-4)}
            </p>
          )}
        </div>
      ) : (
        <div className={clsx("space-y-4", stage === "processing" && "pointer-events-none opacity-60")}>
          {/* Order summary */}
          <div className="rounded-2xl border border-line">
            <div className="divide-y divide-line">
              {lines.map((l, i) => (
                <div key={i} className={clsx("flex items-center justify-between px-4 py-2.5 text-[15px]", l.muted && "text-ink-3")}>
                  <span>{l.label}</span>
                  <span className={clsx("tabular-nums", !l.muted && "font-semibold")}>
                    {l.amount < 0 ? `−${money(-l.amount)}` : money(l.amount)}
                  </span>
                </div>
              ))}
            </div>
            <div className="flex items-center justify-between rounded-b-2xl bg-surface-2 px-4 py-3">
              <span className="font-bold">Total</span>
              <span className="text-xl font-extrabold tabular-nums">{money(Math.max(total, 0))}</span>
            </div>
          </div>

          {/* Card */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <p className="text-xs font-bold uppercase tracking-wider text-ink-3">
                {free ? "Card on file (not charged)" : "Pay with card"}
              </p>
              <span className="flex items-center gap-1 text-[11px] font-semibold text-brand-dark">
                <ShieldCheck className="h-3.5 w-3.5" /> Secure
              </span>
            </div>
            <div className="overflow-hidden rounded-2xl border border-line bg-white focus-within:border-brand">
              <div className="flex items-center gap-2 border-b border-line px-3">
                <CreditCard className="h-5 w-5 shrink-0 text-ink-3" />
                <input
                  aria-label="Card number"
                  inputMode="numeric"
                  autoComplete="cc-number"
                  value={card}
                  onChange={(e) => setCard(fmtCard(e.target.value))}
                  className="h-12 min-w-0 flex-1 bg-transparent text-[16px] font-semibold tracking-wide outline-none"
                />
                <span className="rounded bg-[#1a1f71] px-1.5 py-0.5 text-[10px] font-extrabold italic text-white">VISA</span>
              </div>
              <div className="flex divide-x divide-line border-b border-line">
                <input
                  aria-label="Expiry (MM/YY)"
                  inputMode="numeric"
                  autoComplete="cc-exp"
                  placeholder="MM/YY"
                  value={exp}
                  onChange={(e) => setExp(fmtExp(e.target.value))}
                  className="h-12 w-1/2 bg-transparent px-3 text-[16px] outline-none"
                />
                <input
                  aria-label="CVC"
                  inputMode="numeric"
                  autoComplete="cc-csc"
                  placeholder="CVC"
                  value={cvc}
                  onChange={(e) => setCvc(digits(e.target.value).slice(0, 4))}
                  className="h-12 w-1/2 bg-transparent px-3 text-[16px] outline-none"
                />
              </div>
              <input
                aria-label="Name on card"
                autoComplete="cc-name"
                placeholder="Name on card"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="h-12 w-full bg-transparent px-3 text-[16px] outline-none"
              />
            </div>
            <p className="mt-1.5 text-[11px] text-ink-3">
              Test card prefilled. {free ? "" : "We place a hold now and charge only after the crew finishes."}
            </p>
          </div>

          <ErrorNote>{error}</ErrorNote>
        </div>
      )}
    </Sheet>
  );
}

const KIND_LABEL: Record<Payment["kind"], string> = {
  authorization: "Authorized",
  adjustment: "Scope adjustment",
  capture: "Charged",
};
const KIND_STYLE: Record<Payment["kind"], string> = {
  authorization: "bg-sky-100 text-sky-800",
  adjustment: "bg-orange-100 text-orange-800",
  capture: "bg-brand-soft text-brand-dark",
};

/** Receipt list for a job (payments table, live). */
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

  // `payments` isn't in the realtime publication; every payment is written in the same
  // transaction as a jobs / scope_adjustments change, so refetch on those.
  useRealtime(
    jobId
      ? [
          { table: "jobs", filter: `id=eq.${jobId}` },
          { table: "scope_adjustments", filter: `job_id=eq.${jobId}` },
        ]
      : [],
    () => load(),
    [jobId, load],
  );

  const captured = items.filter((p) => p.kind === "capture").reduce((s, p) => s + p.amount, 0);
  const held = items.filter((p) => p.kind !== "capture").reduce((s, p) => s + p.amount, 0);
  const isCaptured = items.some((p) => p.kind === "capture");

  return (
    <div className="rounded-2xl border border-line/60 bg-white shadow-card">
      <div className="flex items-center justify-between px-4 pb-2 pt-3">
        <p className="flex items-center gap-1.5 font-bold">
          <Receipt className="h-4 w-4 text-ink-3" /> Receipt
        </p>
        <TestBadge />
      </div>
      {loading ? (
        <div className="flex justify-center py-4">
          <Spinner className="h-5 w-5" />
        </div>
      ) : items.length === 0 ? (
        <p className="px-4 pb-4 text-sm text-ink-3">{error ?? "No payments yet."}</p>
      ) : (
        <>
          <ul className="divide-y divide-line">
            {items.map((p) => (
              <li key={p.id} className="flex items-center gap-3 px-4 py-2.5">
                <span className={clsx("rounded-full px-2 py-0.5 text-[11px] font-bold", KIND_STYLE[p.kind])}>
                  {KIND_LABEL[p.kind]}
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs text-ink-3">
                    {p.method_label} ·{" "}
                    {new Date(p.created_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}{" "}
                    {new Date(p.created_at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}
                  </p>
                </div>
                <span className="font-semibold tabular-nums">
                  {p.kind === "adjustment" && p.amount > 0 ? "+" : ""}
                  {p.amount < 0 ? `−${money(-p.amount)}` : money(p.amount)}
                </span>
              </li>
            ))}
          </ul>
          <div className="flex items-center justify-between rounded-b-2xl bg-surface-2 px-4 py-3">
            <span className="text-sm font-bold">{isCaptured ? "Total charged" : "Authorized (not yet charged)"}</span>
            <span className="text-lg font-extrabold tabular-nums">{money(isCaptured ? captured : held)}</span>
          </div>
        </>
      )}
    </div>
  );
}
