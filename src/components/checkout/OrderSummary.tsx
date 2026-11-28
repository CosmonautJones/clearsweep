import clsx from "clsx";
import { money } from "@/lib/format";

export interface CheckoutLine { label: string; amount: number; muted?: boolean }

/** Itemized quote with the amount due today. Shared by the simulated and the Stripe checkout sheets. */
export function OrderSummary({ lines, total }: { lines: CheckoutLine[]; total: number }) {
  return (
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
  );
}
