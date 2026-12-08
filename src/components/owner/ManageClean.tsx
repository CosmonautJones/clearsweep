"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { Ban, CalendarClock, CheckCircle2, ChevronRight, DoorClosed, HandCoins, Lock, MessageCircle, RefreshCcw, RotateCcw, SearchCheck, UserRoundCog, UserRoundPlus, UserRoundX } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { ConfirmSheet, Consequence } from "@/components/ops/ConfirmSheet";
import { opsRpc } from "@/components/ops/rpc";
import { ChatDrawer } from "@/components/chat/ChatDrawer";
import { AssignSheet } from "@/components/owner/AssignSheet";
import { OwnerCancelSheet } from "@/components/owner/OwnerCancelSheet";
import { PaidOfflineSheet } from "@/components/owner/PaidOfflineSheet";
import { ResolveUnknownSheet } from "@/components/owner/ResolveUnknownSheet";
import { useOutcomeUnknown } from "@/components/owner/data";
import { owedOnJob } from "@/lib/payments/receipt";
import { RescheduleSheet } from "@/components/schedule/RescheduleSheet";
import { supabase } from "@/lib/supabase";
import { money, windowLabel } from "@/lib/format";
import { NOTE_MAX, isNotSetUp, opsErrorMessage, ownerActions } from "@/lib/ops";
import { noShowTooEarly, refusalOf, windowStartLabel } from "@/lib/refusals";
import { Sheet } from "@/components/ui/Sheet";
import type { Job } from "@/lib/types";

type Open = null | "assign" | "reschedule" | "cancel" | "crew" | "customer" | "chat" | "retry" | "offline" | "resolve" | "refund";
const person = (name?: string) => (name ?? "").split(" · ")[0].trim();

/**
 * Owner controls for one job: dispatch, reschedule, the "something went wrong" actions and the
 * private note. Every action opens its own confirm sheet; nothing here changes a job on one tap.
 */
export function ManageClean({ job, customer, crew, messageCount, onChanged }: { job: Job; customer?: string; crew?: string; messageCount?: number; onChanged: () => void }) {
  const [open, setOpen] = useState<Open>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [refundAmt, setRefundAmt] = useState("");
  const [refundReason, setRefundReason] = useState("");
  const [refundBusy, setRefundBusy] = useState(false);
  const [refundErr, setRefundErr] = useState<string | null>(null);
  // Bumped after each action so the private note is re-read (a crew no-show writes to it).
  const [noteVersion, setNoteVersion] = useState(0);
  const a = ownerActions(job);
  // Real payments only: a balance (or plan-visit deposit) the card on file hasn't paid yet.
  const owed = owedOnJob(job);
  const owedWhat = owed?.kind === "deposit" ? "deposit" : "balance";
  // A failed charge whose result never came back must be checked in Stripe, not retried blind.
  // The job row says so itself (`checking`); on a database without that value, the overview does.
  const looked = useOutcomeUnknown(job.id, owed?.status === "failed", noteVersion);
  const unknown = owed?.status === "checking" ? true : looked;
  // 0.8.1: a no-show can only be recorded once the arrival window has started. Before that the two
  // rows stay where people look for them, but lead to the right action instead (cancel / unassign).
  // `early` also covers the server saying so (CS013) when this device's clock is ahead.
  const [refusedEarly, setRefusedEarly] = useState(false);
  const early = noShowTooEarly(job) || refusedEarly;
  const noShow = async (who: "crew" | "customer") => {
    const { error: e } = await opsRpc("report_no_show", { p_job_id: job.id, p_who: who });
    // The confirmation gives way to the "too early" sheet, which offers what can be done now.
    if (refusalOf(e)?.kind === "too_early") setRefusedEarly(true);
    return e;
  };
  const crewFirst = person(crew) || "The cleaner";
  const customerName = person(customer) || "The customer";

  useEffect(() => {
    setOpen(null);
    setNotice(null);
    setRefusedEarly(false);
  }, [job.id]);

  // A status line describes the last action only: opening the next action clears it.
  useEffect(() => {
    if (open) setNotice(null);
  }, [open]);

  const done = (message: string) => {
    setOpen(null);
    setNotice(message);
    setNoteVersion((v) => v + 1);
    onChanged();
  };

  return (
    <section aria-label="Manage this clean" className="space-y-3">
      <p className="text-[13px] font-bold uppercase tracking-wider text-ink-3">Manage this clean</p>

      {notice && (
        <p role="status" className="flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-900">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> {notice}
        </p>
      )}

      {/* Always there, whatever the status: a customer may write before anyone is assigned, or after a cancellation. */}
      <Group>
        <Row
          icon={MessageCircle}
          label={messageCount ? `Messages (${messageCount})` : "Messages"}
          sub={job.crew_id ? `Chat with ${customerName === "The customer" ? "the customer" : customerName} and ${person(crew) || "the cleaner"}` : `Chat with ${customerName === "The customer" ? "the customer" : customerName}`}
          onClick={() => setOpen("chat")}
        />
        {(job.status === "completed" || job.status === "cancelled" || job.deposit_amount > 0) && (
          <Row
            icon={RotateCcw}
            label="Issue refund"
            sub="Full or partial refund back to the customer"
            onClick={() => {
              setRefundAmt(String(job.status === "completed" ? job.estimated_price : job.deposit_amount || job.estimated_price));
              setRefundReason("");
              setRefundErr(null);
              setOpen("refund");
            }}
          />
        )}
      </Group>

      {(a.assign || a.reassign || a.reschedule) && (
        <Group>
          {(a.assign || a.reassign) && (
            <Row
              icon={a.assign ? UserRoundPlus : UserRoundCog}
              label={a.assign ? "Assign a cleaner" : "Reassign or unassign"}
              sub={a.assign ? "Nobody has claimed this yet" : `${person(crew) || "A cleaner"} is assigned`}
              onClick={() => setOpen("assign")}
            />
          )}
          {a.reschedule && (
            <Row icon={CalendarClock} label="Reschedule" sub={windowLabel(job.scheduled_window, job.scheduled_end)} onClick={() => setOpen("reschedule")} />
          )}
        </Group>
      )}

      {owed && (
        <div>
          <p className="mb-1.5 text-xs font-semibold text-ink-3">
            {unknown
              ? `We don't know if the ${money(owed.amount)} ${owedWhat} was charged`
              : owed.status === "failed"
                ? `The card was declined for the ${money(owed.amount)} ${owedWhat}`
                : `${money(owed.amount)} ${owedWhat} is due`}
          </p>
          <Group>
            {unknown ? (
              <Row icon={SearchCheck} label="Check in Stripe" sub="Say whether it was charged before anything is retried" onClick={() => setOpen("resolve")} />
            ) : unknown === false ? (
              <Row
                icon={RefreshCcw}
                label="Retry payment"
                sub={owed.status === "failed" ? "Charge the card on file again now" : "Run the charge again now"}
                onClick={() => setOpen("retry")}
              />
            ) : null}
            <Row icon={HandCoins} label="Mark paid offline" sub="They paid you another way: cash, cheque, transfer" onClick={() => setOpen("offline")} />
          </Group>
        </div>
      )}

      {(a.crewNoShow || a.customerNoShow || a.cancel) && (
        <div>
          <p className="mb-1.5 text-xs font-semibold text-ink-3">If something went wrong</p>
          <Group>
            {a.crewNoShow && (
              <Row icon={UserRoundX} label="Cleaner didn't show" sub={early ? `Can be recorded from ${windowStartLabel(job.scheduled_window)}` : "Back to open for reassignment"} onClick={() => setOpen("crew")} />
            )}
            {a.customerNoShow && (
              <Row icon={DoorClosed} label="Customer wasn't there" sub={early ? `Can be recorded from ${windowStartLabel(job.scheduled_window)}` : "Cancel and keep the deposit"} onClick={() => setOpen("customer")} />
            )}
            {a.cancel && (
              <Row
                danger
                icon={Ban}
                label="Cancel this clean"
                sub={job.deposit_amount > 0 ? `Refund or keep the ${money(job.deposit_amount)} deposit` : "Take it off the schedule"}
                onClick={() => setOpen("cancel")}
              />
            )}
          </Group>
        </div>
      )}

      <OwnerNote key={noteVersion} jobId={job.id} />

      {/* Sheets stay mounted whatever the status, so a result screen survives the job changing underneath it. */}
      <ChatDrawer
        asOwner
        jobId={job.id}
        otherPartyName={job.crew_id && person(crew) ? `${customerName} & ${person(crew)}` : customerName}
        open={open === "chat"}
        onClose={() => setOpen(null)}
      />
      <AssignSheet job={job} crewName={crew} open={open === "assign"} onClose={() => setOpen(null)} onDone={done} />
      <RescheduleSheet job={job} who="owner" open={open === "reschedule"} onClose={() => setOpen(null)} onDone={onChanged} />
      <OwnerCancelSheet job={job} customer={person(customer) || undefined} open={open === "cancel"} onClose={() => setOpen(null)} onCancelled={onChanged} />
      <ConfirmSheet
        open={open === "retry"}
        onClose={() => setOpen(null)}
        title="Retry this payment?"
        confirmLabel="Yes, charge the card"
        run={async () => (await opsRpc("owner_retry_payment", { p_job_id: job.id })).error}
        onDone={() => done("Payment queued. You'll get a notification when it goes through or fails.")}
      >
        <p>
          Retrying will:
        </p>
        <ul className="space-y-1.5">
          <Consequence>
            Charge <b className="text-ink">{customerName === "The customer" ? "the customer" : customerName}</b>&apos;s card on file
            {owed ? (
              <>
                {" "}
                <b className="text-ink">{money(owed.amount)}</b> for the {owedWhat}
              </>
            ) : null}
            , within a few minutes.
          </Consequence>
          <Consequence>Notify you and the customer with the result.</Consequence>
          <Consequence>Leave the clean and its receipt as they are until the bank answers.</Consequence>
        </ul>
      </ConfirmSheet>
      <ResolveUnknownSheet jobId={job.id} owed={owed} open={open === "resolve"} onClose={() => setOpen(null)} onDone={done} />
      <PaidOfflineSheet
        jobId={job.id}
        owed={owed}
        customer={customerName === "The customer" ? "the customer" : customerName}
        open={open === "offline"}
        onClose={() => setOpen(null)}
        onDone={done}
      />
      <Sheet
        open={open === "refund"}
        onClose={() => !refundBusy && setOpen(null)}
        disableClose={refundBusy}
        title="Issue a refund"
        footer={
          <div className="flex gap-2">
            <Button variant="secondary" full disabled={refundBusy} onClick={() => setOpen(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              full
              loading={refundBusy}
              onClick={async () => {
                const amt = parseFloat(refundAmt);
                if (!Number.isFinite(amt) || amt <= 0) {
                  setRefundErr("Enter a refund amount above $0");
                  return;
                }
                setRefundBusy(true);
                setRefundErr(null);
                const { error: e } = await opsRpc("owner_issue_refund", {
                  p_job_id: job.id,
                  p_amount: Math.round(amt * 100) / 100,
                  p_reason: refundReason.trim() || "Owner refund",
                });
                setRefundBusy(false);
                if (e) {
                  setRefundErr(opsErrorMessage(e));
                  return;
                }
                done(`Refund of ${money(amt)} issued.`);
              }}
            >
              Issue refund
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          <p className="text-sm text-ink-2">
            Refund part or all of what {customerName} has paid on this clean. The server checks the maximum refundable balance automatically.
          </p>
          <label className="block">
            <span className="text-xs font-semibold text-ink-2">Refund amount ($)</span>
            <input
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0.01"
              value={refundAmt}
              onChange={(e) => setRefundAmt(e.target.value)}
              className="mt-1 h-11 w-full rounded-xl border border-line bg-card px-3 text-base font-bold tabular-nums outline-none focus:border-brand"
            />
          </label>
          <label className="block">
            <span className="text-xs font-semibold text-ink-2">Reason</span>
            <input
              type="text"
              value={refundReason}
              onChange={(e) => setRefundReason(e.target.value)}
              maxLength={300}
              placeholder="e.g. Missed room make-good, goodwill credit"
              className="mt-1 h-11 w-full rounded-xl border border-line bg-card px-3 text-sm outline-none focus:border-brand"
            />
          </label>
          <ErrorNote>{refundErr}</ErrorNote>
        </div>
      </Sheet>
      <TooEarlySheet
        open={early && (open === "crew" || open === "customer")}
        who={open === "crew" ? "crew" : "customer"}
        starts={windowStartLabel(job.scheduled_window)}
        name={open === "crew" ? crewFirst : customerName}
        canCancel={a.cancel}
        canUnassign={a.unassign}
        onClose={() => setOpen(null)}
        onCancelInstead={() => setOpen("cancel")}
        onUnassignInstead={() => setOpen("assign")}
      />
      <ConfirmSheet
        open={!early && open === "crew"}
        onClose={() => setOpen(null)}
        title="Cleaner didn't show?"
        confirmLabel="Yes, send back to open"
        danger
        run={() => noShow("crew")}
        onDone={() => done(`Marked as a no-show. ${crewFirst} is off this clean and it's open again.`)}
      >
        <p>
          Marking <b className="text-ink">{crewFirst}</b> as a no-show will:
        </p>
        <ul className="space-y-1.5">
          <Consequence>Take {crewFirst} off this clean and put it back to <b className="text-ink">open</b>, so you can assign someone else or another cleaner can claim it.</Consequence>
          <Consequence>Record the no-show in this clean&apos;s private note.</Consequence>
          <Consequence>Leave the customer&apos;s booking, time and deposit as they are.</Consequence>
        </ul>
      </ConfirmSheet>
      <ConfirmSheet
        open={!early && open === "customer"}
        onClose={() => setOpen(null)}
        title="Customer wasn't there?"
        confirmLabel={job.deposit_amount > 0 ? "Yes, cancel & keep deposit" : "Yes, cancel the clean"}
        danger
        run={() => noShow("customer")}
        onDone={() => done("Cancelled as a customer no-show. The deposit was kept.")}
      >
        <p>
          Marking <b className="text-ink">{customerName}</b> as a no-show will:
        </p>
        <ul className="space-y-1.5">
          <Consequence>
            <b className="text-ink">Cancel</b> this clean. It can&apos;t be undone.
          </Consequence>
          <Consequence>
            {job.deposit_amount > 0 ? (
              <>
                <b className="text-ink">Keep the {money(job.deposit_amount)} deposit</b>. Nothing is refunded.
              </>
            ) : (
              "Keep any deposit paid. Nothing is refunded."
            )}
          </Consequence>
          <Consequence>Tell the customer and the cleaner, with the reason &ldquo;Customer no-show&rdquo;.</Consequence>
        </ul>
      </ConfirmSheet>
    </section>
  );
}

/**
 * Shown instead of the no-show confirmation while the arrival window hasn't started: says why, and
 * offers what the owner can do now (cancel the clean; for a cleaner, unassign or reassign).
 */
function TooEarlySheet({
  open,
  who,
  starts,
  name,
  canCancel,
  canUnassign,
  onClose,
  onCancelInstead,
  onUnassignInstead,
}: {
  open: boolean;
  who: "crew" | "customer";
  starts: string;
  name: string;
  canCancel: boolean;
  canUnassign: boolean;
  onClose: () => void;
  onCancelInstead: () => void;
  onUnassignInstead: () => void;
}) {
  const crew = who === "crew";
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="Too early for a no-show"
      footer={
        <div className="flex gap-2">
          <Button variant="secondary" size="lg" className="shrink-0 px-5 max-[379px]:px-4" onClick={onClose}>
            Not now
          </Button>
          {crew && canUnassign ? (
            <Button size="lg" className="min-w-0 flex-1 px-4 leading-tight" onClick={onUnassignInstead}>
              Reassign or unassign
            </Button>
          ) : canCancel ? (
            <Button variant="danger" size="lg" className="min-w-0 flex-1 px-4 leading-tight" onClick={onCancelInstead}>
              Cancel this clean instead
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="space-y-3 text-[15px] text-ink-2">
        <p>
          A no-show can only be recorded once the arrival window has started: <b className="text-ink">{starts}</b>. Until then nobody has missed anything.
        </p>
        {crew ? (
          <p>
            If <b className="text-ink">{name}</b> can&apos;t make it, take them off the clean now: it goes back to open, or you can give it to someone else. The customer&apos;s booking doesn&apos;t change.
          </p>
        ) : (
          <p>
            To call this clean off before then, <b className="text-ink">cancel it instead</b>. You choose there whether <b className="text-ink">{name === "The customer" ? "the customer" : name}</b> gets the deposit back.
          </p>
        )}
      </div>
    </Sheet>
  );
}

function Group({ children }: { children: React.ReactNode }) {
  return <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line">{children}</div>;
}

function Row({
  icon: Icon,
  label,
  sub,
  onClick,
  danger,
}: {
  icon: React.ComponentType<{ className?: string }>;
  label: string;
  sub: string;
  onClick: () => void;
  danger?: boolean;
}) {
  return (
    <button type="button" onClick={onClick} className="flex min-h-14 w-full items-center gap-3 bg-card px-3 py-2.5 text-left transition hover:bg-surface-2 active:bg-surface-2">
      <span className={clsx("flex h-9 w-9 shrink-0 items-center justify-center rounded-full", danger ? "bg-red-50 text-danger" : "bg-surface-2 text-ink-2")}>
        <Icon className="h-[18px] w-[18px]" />
      </span>
      <span className="min-w-0 flex-1">
        <span className={clsx("block text-[15px] font-bold leading-tight", danger && "text-danger")}>{label}</span>
        <span className="mt-0.5 block text-xs leading-snug text-ink-3">{sub}</span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
    </button>
  );
}

/** Free-text note only the owner can read (`job_owner_notes` + `set_owner_note`). Hidden until the table exists. */
function OwnerNote({ jobId }: { jobId: string }) {
  const [saved, setSaved] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [state, setState] = useState<"loading" | "ready" | "hidden" | "failed">("loading");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [justSaved, setJustSaved] = useState(false);

  const load = useCallback(async () => {
    setState("loading");
    setError(null);
    setJustSaved(false);
    let res: { data: { note: string | null } | null; error: unknown };
    try {
      res = await supabase().from("job_owner_notes").select("note").eq("job_id", jobId).maybeSingle();
    } catch (e) {
      res = { data: null, error: e };
    }
    if (res.error) return setState(isNotSetUp(res.error) ? "hidden" : "failed");
    const note = res.data?.note ?? "";
    setSaved(note);
    setText(note);
    setState("ready");
  }, [jobId]);

  useEffect(() => {
    void load();
  }, [load]);

  if (state === "hidden") return null;

  const save = async () => {
    setBusy(true);
    setError(null);
    setJustSaved(false);
    const note = text.trim();
    const { error: e } = await opsRpc("set_owner_note", { p_job_id: jobId, p_note: note });
    setBusy(false);
    if (e) return setError(opsErrorMessage(e));
    setSaved(note);
    setText(note);
    setJustSaved(true);
  };

  const dirty = saved !== null && text.trim() !== saved;
  return (
    <div>
      <label htmlFor="owner-note" className="mb-1.5 flex items-center gap-1.5 text-sm font-bold">
        <Lock className="h-3.5 w-3.5 shrink-0 text-ink-3" /> Private note — only the owner sees this
      </label>
      {state === "failed" ? (
        <div className="space-y-2">
          <ErrorNote>Couldn&apos;t load the note.</ErrorNote>
          <Button variant="secondary" size="sm" className="h-11!" onClick={load}>
            Try again
          </Button>
        </div>
      ) : (
        <>
          <textarea
            id="owner-note"
            value={text}
            disabled={state === "loading" || busy}
            onChange={(e) => {
              setText(e.target.value);
              setJustSaved(false);
            }}
            rows={3}
            maxLength={NOTE_MAX}
            placeholder={state === "loading" ? "Loading…" : "Gate code changed, prefers texts, follow up Friday…"}
            className="w-full resize-none rounded-xl border border-line bg-card px-3 py-2 text-sm outline-none focus:border-brand disabled:bg-surface-2"
          />
          <div className="mt-1 flex items-center justify-between gap-3">
            <span role="status" className="text-xs text-ink-3">
              {justSaved ? (
                <span className="flex items-center gap-1 font-semibold text-emerald-700">
                  <CheckCircle2 className="h-3.5 w-3.5" /> {saved ? "Saved" : "Note removed"}
                </span>
              ) : (
                `${text.length.toLocaleString()} / ${NOTE_MAX.toLocaleString()}`
              )}
            </span>
            {(dirty || busy) && (
              <Button variant="dark" loading={busy} onClick={save}>
                Save note
              </Button>
            )}
          </div>
          <ErrorNote>{error}</ErrorNote>
        </>
      )}
    </div>
  );
}
