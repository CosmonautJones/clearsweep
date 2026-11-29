"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { CheckCircle2, CreditCard, Lock } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { errMsg, money } from "@/lib/format";
import { TestBadge } from "./ModeTag";
import { OrderSummary, type CheckoutLine } from "./OrderSummary";

export type { CheckoutLine };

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
          <OrderSummary lines={lines} total={total} />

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
