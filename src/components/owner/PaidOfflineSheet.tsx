"use client";

import { useEffect, useState } from "react";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { Consequence } from "@/components/ops/ConfirmSheet";
import { opsRpc } from "@/components/ops/rpc";
import { money } from "@/lib/format";
import { NOTE_MAX, opsErrorMessage } from "@/lib/ops";
import type { Owed } from "@/lib/payments/receipt";

/** Owner: record that a balance was settled outside the app (`owner_mark_paid_offline`). A note is required. */
export function PaidOfflineSheet({
  jobId,
  owed,
  customer,
  open,
  onClose,
  onDone,
}: {
  jobId: string;
  owed: Owed | null;
  customer: string;
  open: boolean;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const [note, setNote] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    setNote("");
    setTouched(false);
    setError(null);
  }, [open]);

  const text = note.trim();
  const amount = owed ? money(owed.amount) : "the amount owed";
  const what = owed?.kind === "deposit" ? "deposit" : "balance";

  const save = async () => {
    setTouched(true);
    if (!text || busy) return;
    setBusy(true);
    setError(null);
    const { error: e } = await opsRpc("owner_mark_paid_offline", { p_job_id: jobId, p_note: text });
    setBusy(false);
    if (e) return setError(opsErrorMessage(e));
    onDone(`Marked as paid offline. The ${what} is settled and the card won't be charged.`);
  };

  return (
    <Sheet
      open={open}
      onClose={busy ? () => {} : onClose}
      title="Mark paid offline?"
      footer={
        <div className="flex gap-2">
          <Button variant="secondary" size="lg" className="shrink-0 px-5 max-[379px]:px-4" disabled={busy} onClick={onClose}>
            Not now
          </Button>
          <Button size="lg" className="min-w-0 flex-1 px-4 leading-tight" loading={busy} onClick={save}>
            Yes, mark as paid
          </Button>
        </div>
      }
    >
      <div className="space-y-3 text-[15px] text-ink-2">
        <p>
          Use this when <b className="text-ink">{customer}</b> has already paid you the <b className="text-ink">{amount}</b> {what} another way. It will:
        </p>
        <ul className="space-y-1.5">
          <Consequence>
            Record {amount} as <b className="text-ink">paid offline</b> on the receipt, with your note.
          </Consequence>
          <Consequence>Stop any further attempt to charge their card for it.</Consequence>
          <Consequence>Not move any money: make sure you really have it.</Consequence>
        </ul>
        <div>
          <label htmlFor="paid-offline-note" className="mb-1.5 block text-sm font-bold text-ink">
            How was it paid? <span className="font-normal text-ink-3">(required)</span>
          </label>
          <textarea
            id="paid-offline-note"
            value={note}
            disabled={busy}
            onChange={(e) => setNote(e.target.value)}
            rows={3}
            maxLength={NOTE_MAX}
            aria-invalid={touched && !text ? true : undefined}
            aria-describedby={touched && !text ? "paid-offline-error" : undefined}
            placeholder="Cash at the door on Friday, cheque #1042, Zelle…"
            className="w-full resize-none rounded-xl border border-line bg-white px-3 py-2 text-sm text-ink outline-none focus:border-brand disabled:bg-surface-2"
          />
          {touched && !text && (
            <p id="paid-offline-error" role="alert" className="mt-1 text-sm font-semibold text-danger">
              Add a note saying how it was paid.
            </p>
          )}
        </div>
        <ErrorNote>{error}</ErrorNote>
      </div>
    </Sheet>
  );
}
