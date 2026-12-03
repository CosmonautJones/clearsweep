"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { BadgeCheck, CalendarClock, MessageCircle } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { WindowPicker } from "@/components/schedule/WindowPicker";
import { opsRpc } from "@/components/ops/rpc";
import { windowLabel } from "@/lib/format";
import { initialSlot, isSameSlot, isTooCloseError, opsErrorMessage, windowForDay, type Slot } from "@/lib/ops";
import { bookingHorizon } from "@/lib/monthGrid";
import { nextDays, windowISO, type WindowKey } from "@/lib/schedule";
import { useMaxDaysAhead } from "@/components/schedule/useMaxDaysAhead";
import { num, type Job } from "@/lib/types";

/**
 * Move a clean to another day / arrival window with `reschedule_job`. The server decides whether
 * it's allowed; when a customer is too close to the start it says so and we offer chat instead.
 */
export function RescheduleSheet({
  job,
  open,
  onClose,
  onDone,
  who,
  onMessage,
}: {
  job: Job;
  open: boolean;
  onClose: () => void;
  onDone: () => void;
  who: "owner" | "customer";
  /** Customer only: opens the job chat when the change can't be made online. */
  onMessage?: () => void;
}) {
  const [opened, setOpened] = useState(() => new Date());
  const days = useMemo(() => nextDays(14, opened), [opened]);
  // Customers need notice for the new time too (rate-card rush hours, snapshotted on the quote).
  const notBefore = useMemo(() => {
    const hours = who === "customer" && job.quote?.rush_hours != null ? num(job.quote.rush_hours) : 0;
    return new Date(opened.getTime() + hours * 3_600_000);
  }, [who, job.quote?.rush_hours, opened]);

  // The month calendar reaches past the strip, up to the owner's booking horizon.
  const maxDays = useMaxDaysAhead();
  const latest = useMemo(() => bookingHorizon(opened, maxDays), [opened, maxDays]);

  const [slot, setSlot] = useState<Slot>({ day: null, win: null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tooClose, setTooClose] = useState(false);
  const [moved, setMoved] = useState<{ start: string; end: string } | null>(null);

  // Fresh state every time the sheet opens (the job may have moved since last time).
  useEffect(() => {
    if (!open) return;
    const now = new Date();
    setOpened(now);
    setError(null);
    setTooClose(false);
    setMoved(null);
  }, [open]);
  useEffect(() => {
    if (open) setSlot(initialSlot(job, days, notBefore, latest));
    // Only when the sheet (re)opens: a realtime refresh of the job mustn't reset a half-made choice.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, days]);

  // The booked day is often several days out: bring the chosen day chip into view in the strip.
  const pickerRef = useRef<HTMLDivElement>(null);
  const dayStamp = slot.day?.getTime();
  useEffect(() => {
    if (!open) return;
    const chip = pickerRef.current?.querySelector<HTMLElement>('button[aria-pressed="true"]');
    const strip = chip?.parentElement;
    if (chip && strip) strip.scrollTo({ left: chip.offsetLeft - strip.offsetLeft - (strip.clientWidth - chip.offsetWidth) / 2 });
  }, [open, dayStamp]);

  const picked = slot.day && slot.win ? windowISO(slot.day, slot.win) : null;
  const same = isSameSlot(job, slot);

  const save = async () => {
    if (!picked) return;
    setBusy(true);
    setError(null);
    setTooClose(false);
    const { error: e } = await opsRpc("reschedule_job", { p_job_id: job.id, p_window: picked.start, p_end: picked.end });
    setBusy(false);
    if (e) {
      setTooClose(who === "customer" && isTooCloseError(e));
      return setError(opsErrorMessage(e));
    }
    setMoved(picked);
    onDone();
  };

  return (
    <Sheet
      open={open}
      onClose={busy ? () => {} : onClose}
      title={moved ? "Time changed" : who === "owner" ? "Reschedule this clean" : "Change time"}
      footer={
        moved ? (
          <Button size="lg" full onClick={onClose}>
            Done
          </Button>
        ) : (
          <Button size="lg" full loading={busy} disabled={!picked || same} onClick={save}>
            {same ? "Pick a different time" : picked ? "Save new time" : "Pick a day and time"}
          </Button>
        )
      }
    >
      {moved ? (
        <div className="flex flex-col items-center gap-3 py-6 text-center">
          <span className="flex h-16 w-16 items-center justify-center rounded-full bg-emerald-50 text-emerald-700">
            <BadgeCheck className="h-9 w-9" />
          </span>
          <p className="text-lg font-extrabold">{windowLabel(moved.start, moved.end)}</p>
          <p className="max-w-xs text-sm text-ink-3">
            {who === "owner"
              ? "The price is unchanged. The customer and the assigned cleaner are told about the new time."
              : "The price is unchanged and your cleaner stays the same. We've let them know."}
          </p>
        </div>
      ) : (
        <div className="space-y-5">
          <p className="flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2.5 text-sm text-ink-2">
            <CalendarClock className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
            <span>
              <span className="block text-[11px] font-bold uppercase tracking-wider text-ink-3">Booked for</span>
              <span className="font-bold text-ink">{windowLabel(job.scheduled_window, job.scheduled_end)}</span>
            </span>
          </p>

          <div ref={pickerRef}>
            <WindowPicker
              days={days}
              day={slot.day}
              onDay={(d) => setSlot((s) => ({ day: d, win: s.win ? windowForDay(d, s.win, notBefore, latest) : null }))}
              win={slot.win}
              onWin={(w: WindowKey) => setSlot((s) => ({ ...s, win: w }))}
              bleed="-mx-5 px-5"
              disabled={busy}
              notBefore={notBefore}
            />
          </div>

          {picked && !same && (
            <p className="text-sm text-ink-2">
              New time: <b className="text-ink">{windowLabel(picked.start, picked.end)}</b>. The price stays the same.
            </p>
          )}

          {error && tooClose ? (
            <div role="alert" className="rounded-2xl bg-amber-50 p-4 text-amber-900">
              <p className="font-extrabold">{error}</p>
              <p className="mt-1 text-sm">Your crew has already planned around this time, so we&apos;ll sort it out with you directly.</p>
              {onMessage && (
                <Button variant="dark" className="mt-3" onClick={onMessage}>
                  <MessageCircle className="h-4 w-4" /> Message us
                </Button>
              )}
            </div>
          ) : (
            <ErrorNote>{error}</ErrorNote>
          )}
        </div>
      )}
    </Sheet>
  );
}
