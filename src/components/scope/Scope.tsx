"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { ArrowRight, Check, Clock, Hourglass, Scale, X } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { duration, errMsg, money, timeAgo } from "@/lib/format";
import { num } from "@/lib/types";
import type { Job, JobStatus, ScopeAdjustment } from "@/lib/types";

/** Live list of scope adjustments for a job, newest first. */
function useAdjustments(jobId: string) {
  const [items, setItems] = useState<ScopeAdjustment[]>([]);
  const [loaded, setLoaded] = useState(false);

  const load = useCallback(async () => {
    if (!jobId) return;
    const { data } = await supabase()
      .from("scope_adjustments")
      .select("*")
      .eq("job_id", jobId)
      .order("created_at", { ascending: false });
    setItems(
      ((data as ScopeAdjustment[]) ?? []).map((a) => ({
        ...a,
        proposed_price: num(a.proposed_price),
        proposed_duration_mins: num(a.proposed_duration_mins),
      })),
    );
    setLoaded(true);
  }, [jobId]);

  useEffect(() => {
    load();
  }, [load]);

  // Job row changes too (status flips) — covers any missed adjustment event.
  useRealtime(
    jobId
      ? [
          { table: "scope_adjustments", filter: `job_id=eq.${jobId}` },
          { table: "jobs", filter: `id=eq.${jobId}` },
        ]
      : [],
    () => load(),
    [jobId, load],
  );

  return { items, setItems, loaded, reload: load };
}

/** Owner-set cleaner pay % from the rate card (live). Falls back to 75% until loaded. */
function useCleanerPayPct() {
  const [pctv, setPct] = useState(0.75);
  const load = useCallback(async () => {
    const { data } = await supabase().from("rate_card").select("cleaner_pay_pct").limit(1).maybeSingle();
    if (data) setPct(num((data as { cleaner_pay_pct: unknown }).cleaner_pay_pct) || 0.75);
  }, []);
  useEffect(() => {
    load();
  }, [load]);
  useRealtime([{ table: "rate_card" }], () => load(), [load]);
  return pctv;
}

/**
 * Crew payout if the customer approves a new TOTAL — mirrors respond_scope_adjustment:
 * clean subtotal shifts by the price delta, payout = (subtotal + rush) × pay% + cleaner travel share.
 */
function payoutFor(job: Job, newTotal: number, payPct: number) {
  const sub = Math.max(0, num(job.clean_subtotal) + (newTotal - num(job.estimated_price)));
  return Math.round((sub + num(job.rush_fee)) * payPct * 100) / 100 + num(job.travel_fee_cleaner);
}

const signed = (n: number, fmt: (v: number) => string) => (n === 0 ? "no change" : `${n > 0 ? "+" : "−"}${fmt(Math.abs(n))}`);

function HistoryLine({ a }: { a: ScopeAdjustment }) {
  const approved = a.status === "approved";
  return (
    <div className="flex items-start gap-2 text-sm">
      <span
        className={clsx(
          "mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full",
          approved ? "bg-brand-soft text-brand-dark" : "bg-surface-2 text-ink-3",
        )}
      >
        {approved ? <Check className="h-3 w-3" /> : <X className="h-3 w-3" />}
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-ink-2">
          <span className="font-semibold text-ink">{approved ? "Approved" : "Declined"}</span> scope change to{" "}
          <span className="font-semibold">{money(a.proposed_price)}</span> · {duration(a.proposed_duration_mins)}
        </p>
        <p className="truncate text-xs text-ink-3">
          “{a.reason}” · {timeAgo(a.responded_at ?? a.created_at)}
        </p>
      </div>
    </div>
  );
}

/** CUSTOMER: live prompt for a pending scope adjustment on this job (Approve / Decline). Renders null if none pending. Also lists past adjustments compactly. */
export function ScopeAdjustmentPrompt({ job }: { job: Job }) {
  const { items, reload } = useAdjustments(job.id);
  const [busy, setBusy] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);

  const pending = items.find((a) => a.status === "pending");
  const past = items.filter((a) => a.status !== "pending");
  if (!pending && past.length === 0) return null;

  const oldPrice = num(job.estimated_price);
  const oldMins = num(job.estimated_duration_mins);

  const respond = async (approve: boolean) => {
    if (!pending) return;
    setBusy(approve ? "approve" : "decline");
    setError(null);
    try {
      const { error: e } = await supabase().rpc("respond_scope_adjustment", {
        p_adjustment_id: pending.id,
        p_approve: approve,
      });
      if (e) throw e;
      await reload();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3">
      {pending && (
        <div className="overflow-hidden rounded-2xl border-2 border-orange-400 bg-card shadow-card">
          <div className="flex items-center gap-2 bg-orange-50 px-4 py-2.5 text-orange-800">
            <Scale className="h-5 w-5" />
            <p className="font-bold">Crew requested a scope change</p>
            <span className="ml-auto text-xs font-medium text-orange-700">{timeAgo(pending.created_at)}</span>
          </div>
          <div className="space-y-3 p-4">
            <p className="rounded-xl bg-surface-2 px-3 py-2 text-[15px] text-ink-2">“{pending.reason}”</p>
            <div className="grid grid-cols-2 gap-2">
              <CompareTile
                label="Price"
                from={money(oldPrice)}
                to={money(pending.proposed_price)}
                delta={signed(pending.proposed_price - oldPrice, money)}
              />
              <CompareTile
                label="Time"
                from={duration(oldMins)}
                to={duration(pending.proposed_duration_mins)}
                delta={signed(pending.proposed_duration_mins - oldMins, duration)}
              />
            </div>
            <p className="text-xs text-ink-3">
              Approving changes your total. Your deposit stays as is — the difference is included in the balance charged
              on approval or when the review window expires.
            </p>
            <ErrorNote>{error}</ErrorNote>
            <div className="flex gap-2">
              <Button variant="secondary" size="lg" full loading={busy === "decline"} disabled={!!busy} onClick={() => respond(false)}>
                Decline
              </Button>
              <Button size="lg" full loading={busy === "approve"} disabled={!!busy} onClick={() => respond(true)}>
                Approve
              </Button>
            </div>
          </div>
        </div>
      )}
      {past.length > 0 && (
        <div className="space-y-2.5 rounded-2xl border border-line/60 bg-card px-4 py-3 shadow-card">
          <p className="text-[11px] font-bold uppercase tracking-wider text-ink-3">Scope changes</p>
          {past.map((a) => (
            <HistoryLine key={a.id} a={a} />
          ))}
        </div>
      )}
    </div>
  );
}

function CompareTile({ label, from, to, delta }: { label: string; from: string; to: string; delta: string }) {
  return (
    <div className="rounded-xl border border-line p-3">
      <p className="text-[11px] font-bold uppercase tracking-wider text-ink-3">{label}</p>
      <div className="mt-1 flex items-center gap-1.5">
        <span className="text-sm text-ink-3 line-through">{from}</span>
        <ArrowRight className="h-3.5 w-3.5 text-ink-3" />
        <span className="text-lg font-extrabold">{to}</span>
      </div>
      <p className="text-xs font-semibold text-orange-700">{delta}</p>
    </div>
  );
}

const QUICK_REASONS = [
  "Heavier buildup than the photos showed",
  "Extra room not in the booking",
  "Pet hair throughout",
  "Clutter needs clearing before cleaning",
];

/**
 * CREW: "Request Scope Adjustment" button + form sheet (revised TOTAL price, time, reason). Enabled only while the
 * job is accepted / in_progress and not paid with a deep-clean credit. Shows pending state live.
 */
export function ScopeAdjustmentButton({ job, className }: { job: Job; className?: string }) {
  const { items, setItems } = useAdjustments(job.id);
  const payPct = useCleanerPayPct();
  const [open, setOpen] = useState(false);
  const [price, setPrice] = useState("");
  const [mins, setMins] = useState("");
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const latest = items[0];
  // Prefer the adjustment row (live) over a possibly stale job prop.
  let status: JobStatus = job.status;
  if (latest?.status === "pending") status = "scope_adjustment_pending";
  else if (status === "scope_adjustment_pending" && latest) status = latest.prev_status;

  const curPrice = num(job.estimated_price);
  const curMins = num(job.estimated_duration_mins);

  if (status === "scope_adjustment_pending") {
    const withdraw = async () => {
      if (!latest?.id || busy) return;
      setBusy(true);
      setError(null);
      const { error: we } = await supabase().rpc("withdraw_scope_adjustment", { p_adjustment_id: latest.id });
      setBusy(false);
      if (we) return setError(errMsg(we));
      setItems((prev) => prev.map((x) => (x.id === latest.id ? { ...x, status: "rejected", responded_at: new Date().toISOString() } : x)));
    };
    return (
      <div className={clsx("space-y-2", className)}>
        <div
          aria-disabled
          className="flex h-12 w-full items-center justify-center gap-2 rounded-full bg-orange-100 px-5 text-[15px] font-semibold text-orange-800"
        >
          <Hourglass className="h-4 w-4 animate-pulse" />
          Waiting for customer approval…
        </div>
        {latest?.id && (
          <Button variant="secondary" size="sm" full loading={busy} onClick={() => void withdraw()}>
            Withdraw scope request
          </Button>
        )}
        <ErrorNote>{error}</ErrorNote>
      </div>
    );
  }

  const creditJob = num(job.credits_redeemed) > 0;
  const enabled = !creditJob && (status === "accepted" || status === "in_progress");
  const disabledReason = creditJob
    ? "Scope changes aren't available on deep-clean credit jobs"
    : enabled
      ? null
      : status === "pending_review"
        ? "Submitted for walk-through — scope is locked"
        : status === "touch_up"
          ? "Touch-ups are part of the original scope"
          : status === "completed" || status === "cancelled"
            ? "This job is closed"
            : "Available once you've accepted the job";
  const lastOutcome = latest && latest.status !== "pending" && Date.now() - new Date(latest.responded_at ?? 0).getTime() < 3600_000 ? latest : null;

  const openForm = () => {
    setPrice(String(curPrice));
    setMins(String(curMins));
    setReason("");
    setError(null);
    setOpen(true);
  };

  const p = parseFloat(price);
  const m = parseInt(mins, 10);
  const dPrice = Number.isFinite(p) ? Math.round((p - curPrice) * 100) / 100 : 0;
  const dMins = Number.isFinite(m) ? m - curMins : 0;
  const valid = p > 0 && m > 0 && reason.trim().length > 0 && (dPrice !== 0 || dMins !== 0);

  const submit = async () => {
    if (!valid) {
      setError("Enter a price, time and reason");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const { data, error: e } = await supabase().rpc("request_scope_adjustment", {
        p_job_id: job.id,
        p_price: Math.round(p * 100) / 100,
        p_mins: m,
        p_reason: reason.trim(),
      });
      if (e) throw e;
      // Show the waiting pill immediately; realtime will confirm.
      setItems((prev) => [
        {
          id: String(data),
          job_id: job.id,
          proposed_price: p,
          proposed_duration_mins: m,
          reason: reason.trim(),
          status: "pending",
          prev_status: job.status,
          created_at: new Date().toISOString(),
          responded_at: null,
        },
        ...prev.filter((x) => x.id !== String(data)),
      ]);
      setOpen(false);
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className={clsx("w-full", className)}>
        <Button
          variant="ghost"
          full
          size="md"
          disabled={!enabled}
          onClick={openForm}
          className="h-12 whitespace-nowrap border-2 border-orange-400 text-orange-800 hover:bg-orange-50"
        >
          <Scale className="h-4 w-4 shrink-0" />
          <span className="max-[379px]:hidden">Request Scope Adjustment</span>
          <span className="min-[380px]:hidden">Request scope change</span>
        </Button>
        {disabledReason && <p className="mt-1.5 text-center text-xs text-ink-3">{disabledReason}</p>}
        {!disabledReason && lastOutcome && (
          <p className={clsx("mt-1.5 text-center text-xs font-semibold", lastOutcome.status === "approved" ? "text-brand-dark" : "text-ink-3")}>
            Customer {lastOutcome.status === "approved" ? "approved" : "declined"} {money(lastOutcome.proposed_price)} ·{" "}
            {duration(lastOutcome.proposed_duration_mins)}
          </p>
        )}
      </div>

      <Sheet
        open={open}
        onClose={() => !busy && setOpen(false)}
        title="Request scope adjustment"
        footer={
          <Button size="lg" full loading={busy} disabled={!valid} onClick={submit}>
            Send to customer
          </Button>
        }
      >
        <div className="space-y-4">
          <p className="text-sm text-ink-3">
            On-site conditions don&apos;t match the booking? Propose a new <b>total</b> price and time — the customer gets a
            live prompt to approve.
          </p>

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-xs font-bold uppercase tracking-wider text-ink-3">New total price</span>
              <div className="mt-1 flex h-12 items-center rounded-xl border border-line bg-card px-3 focus-within:border-brand">
                <span className="text-ink-3">$</span>
                <input
                  type="number"
                  inputMode="decimal"
                  min={1}
                  step={5}
                  value={price}
                  onChange={(e) => setPrice(e.target.value)}
                  className="w-full bg-transparent pl-1 text-lg font-bold outline-none"
                />
              </div>
              <span className="mt-1 block text-xs text-ink-3">Now {money(curPrice)}</span>
            </label>
            <label className="block">
              <span className="text-xs font-bold uppercase tracking-wider text-ink-3">Revised time</span>
              <div className="mt-1 flex h-12 items-center rounded-xl border border-line bg-card px-3 focus-within:border-brand">
                <input
                  type="number"
                  inputMode="numeric"
                  min={15}
                  step={15}
                  value={mins}
                  onChange={(e) => setMins(e.target.value)}
                  className="w-full bg-transparent text-lg font-bold outline-none"
                />
                <span className="text-sm text-ink-3">min</span>
              </div>
              <span className="mt-1 block text-xs text-ink-3">Now {duration(curMins)}</span>
            </label>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-xl bg-orange-50 px-3 py-2.5 text-sm">
            <span className="flex items-center gap-1.5 font-semibold text-orange-800">
              <Clock className="h-4 w-4 shrink-0" />
              <span className="whitespace-nowrap">
                {dPrice === 0 && dMins === 0 ? "No change yet" : `${signed(dPrice, money)} · ${signed(dMins, duration)}`}
              </span>
            </span>
            {Number.isFinite(p) && p > 0 && (
              <span className="shrink-0 text-right text-ink-2">
                Your payout ≈ <span className="font-bold">{money(payoutFor(job, p, payPct))}</span>
              </span>
            )}
          </div>
          <p className="-mt-2 text-xs text-ink-3">
            ≈ {Math.round(payPct * 100)}% of the added amount goes to you (now {money(num(job.crew_payout))}).
          </p>

          <label className="block">
            <span className="text-xs font-bold uppercase tracking-wider text-ink-3">Reason</span>
            <textarea
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              rows={3}
              maxLength={500}
              placeholder="What's different from the booking?"
              className="mt-1 w-full resize-none rounded-xl border border-line bg-card px-3 py-2.5 text-[15px] outline-none focus:border-brand"
            />
          </label>
          <div className="flex flex-wrap gap-2">
            {QUICK_REASONS.map((r) => (
              <button
                key={r}
                type="button"
                onClick={() => setReason(r)}
                className={clsx(
                  "rounded-full border px-3 py-1.5 text-xs font-semibold transition",
                  reason === r ? "border-brand bg-brand-soft text-brand-dark" : "border-line text-ink-2 hover:bg-surface-2",
                )}
              >
                {r}
              </button>
            ))}
          </div>
          <ErrorNote>{error}</ErrorNote>
        </div>
      </Sheet>
    </>
  );
}
