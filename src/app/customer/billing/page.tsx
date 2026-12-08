"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, ChevronRight, Printer, Receipt } from "lucide-react";
import { Button, Card, EmptyState, ErrorNote, PageLoader, Pill } from "@/components/ui";
import { BOOKING_LABEL, money, windowLabel } from "@/lib/format";
import { supabase } from "@/lib/supabase";
import { num, type BookingType } from "@/lib/types";

interface BillingRow {
  id: string;
  job_id: string | null;
  amount: number;
  kind: string;
  status: string;
  method_label: string | null;
  failure_message: string | null;
  created_at: string;
  booking_type: BookingType | null;
  scheduled_window: string | null;
  address: string | null;
}

interface BillingSummary {
  total_paid: number;
  unpaid_count: number;
  rows: BillingRow[];
}

const KIND_LABEL: Record<string, string> = {
  deposit: "Deposit",
  balance: "Balance",
  tip: "Cleaner tip",
  cancel_fee: "Late-cancel fee",
  refund: "Refund",
  forfeit: "Forfeited deposit",
  adjustment: "Payment",
};

const STATUS_CLASS: Record<string, string> = {
  succeeded: "bg-emerald-100! text-emerald-800!",
  refunded: "bg-emerald-100! text-emerald-800!",
  pending: "bg-amber-100! text-amber-900!",
  failed: "bg-red-100! text-danger!",
  cancelled: "bg-surface-2! text-ink-3!",
};

export default function CustomerBillingPage() {
  const [data, setData] = useState<BillingSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    supabase()
      .rpc("customer_billing_history", { p_limit: 100, p_offset: 0 })
      .then(({ data: d, error: e }) => {
        if (!alive) return;
        if (e) {
          setError("Could not load your billing history. Please try again.");
          return;
        }
        const raw = (d ?? {}) as Partial<BillingSummary>;
        setData({
          total_paid: num(raw.total_paid),
          unpaid_count: num(raw.unpaid_count),
          rows: Array.isArray(raw.rows) ? raw.rows : [],
        });
      });
    return () => {
      alive = false;
    };
  }, []);

  if (!data && !error) return <PageLoader />;

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <Link href="/customer" className="inline-flex h-10 items-center gap-1.5 text-sm font-bold text-ink-2 hover:text-ink">
          <ArrowLeft className="h-4 w-4" /> Home
        </Link>
        <Button variant="secondary" size="sm" onClick={() => window.print()} className="print:hidden">
          <Printer className="h-4 w-4" /> Print / Save PDF
        </Button>
      </div>

      <div>
        <h1 className="text-2xl font-extrabold tracking-tight">Billing &amp; receipts</h1>
        <p className="text-sm text-ink-3">Every deposit, balance, tip, and refund across your cleans.</p>
      </div>

      <ErrorNote>{error}</ErrorNote>

      {data && (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Card className="p-4">
              <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Total paid</p>
              <p className="mt-1 text-2xl font-extrabold tabular-nums">{money(data.total_paid)}</p>
            </Card>
            <Card className="p-4">
              <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Transactions</p>
              <p className="mt-1 text-2xl font-extrabold tabular-nums">{data.rows.length}</p>
            </Card>
          </div>

          {data.unpaid_count > 0 && (
            <div role="alert" className="flex items-start gap-2.5 rounded-2xl border border-red-300 bg-red-50 p-4 text-sm text-red-900">
              <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-red-600" />
              <div>
                <p className="font-extrabold">
                  {data.unpaid_count} unpaid charge{data.unpaid_count === 1 ? "" : "s"} need attention
                </p>
                <p className="mt-0.5 text-xs">
                  Open the failed charge below to update your card and retry payment.
                </p>
              </div>
            </div>
          )}

          {data.rows.length === 0 ? (
            <EmptyState
              icon={<Receipt className="h-10 w-10" />}
              title="No payments yet"
              body="Once you book your first clean, every receipt will show up here."
            />
          ) : (
            <Card className="divide-y divide-line overflow-hidden">
              {data.rows.map((row) => {
                const amt = num(row.amount);
                const inner = (
                  <div className="flex items-center justify-between gap-3 p-4 hover:bg-surface/60">
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-bold text-sm">{KIND_LABEL[row.kind] ?? row.kind}</span>
                        <Pill className={STATUS_CLASS[row.status]}>{row.status}</Pill>
                      </div>
                      <p className="mt-0.5 truncate text-xs text-ink-2">
                        {row.booking_type ? BOOKING_LABEL[row.booking_type] : "Clean"}
                        {row.scheduled_window ? ` · ${windowLabel(row.scheduled_window)}` : ""}
                      </p>
                      <p className="mt-0.5 truncate text-[11px] text-ink-3">
                        {new Date(row.created_at).toLocaleDateString()}
                        {row.method_label ? ` · ${row.method_label}` : ""}
                      </p>
                      {row.status === "failed" && row.failure_message && (
                        <p className="mt-1 text-xs font-semibold text-danger">{row.failure_message}</p>
                      )}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <span className={`text-sm font-extrabold tabular-nums ${amt < 0 ? "text-emerald-700" : ""}`}>
                        {amt < 0 ? `−${money(Math.abs(amt))}` : money(amt)}
                      </span>
                      {row.job_id && <ChevronRight className="h-4 w-4 text-ink-3 print:hidden" />}
                    </div>
                  </div>
                );
                return row.job_id ? (
                  <Link key={row.id} href={`/customer/jobs/${row.job_id}`} className="block">
                    {inner}
                  </Link>
                ) : (
                  <div key={row.id}>{inner}</div>
                );
              })}
            </Card>
          )}
        </>
      )}
    </div>
  );
}
