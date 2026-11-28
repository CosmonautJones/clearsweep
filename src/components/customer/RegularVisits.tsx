"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { CalendarCheck, CalendarClock, ChevronRight, PauseCircle, PlayCircle, Repeat } from "lucide-react";
import { Button, Card, ErrorNote } from "@/components/ui";
import { opsRpc } from "@/components/ops/rpc";
import { windowLabel } from "@/lib/format";
import { VISIT_WINDOWS, WEEKDAYS, cadenceDays, isWeekday, isWindowKey, nextVisit, opsErrorMessage, visitSummary } from "@/lib/ops";
import type { WindowKey } from "@/lib/schedule";
import type { Job, Profile, SubscriptionPlan } from "@/lib/types";

/**
 * Plan members choose the weekday + arrival window for their recurring visits; the scheduler books
 * them automatically. Renders nothing until the database has the preference columns.
 */
export function RegularVisits({
  profile,
  plan,
  jobs,
  onSaved,
}: {
  profile: Profile;
  plan: SubscriptionPlan | null;
  jobs: Job[];
  onSaved: () => void | Promise<void>;
}) {
  const savedDay = isWeekday(profile.visit_weekday) ? profile.visit_weekday : null;
  const savedWin = isWindowKey(profile.visit_window) ? profile.visit_window : null;
  const isSet = savedDay !== null && savedWin !== null;
  const paused = !!profile.recurring_paused;

  const [editing, setEditing] = useState(!isSet);
  const [day, setDay] = useState<number | null>(savedDay);
  const [win, setWin] = useState<WindowKey | null>(savedWin);
  const [busy, setBusy] = useState<null | "save" | "pause">(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);

  // Follow the profile when it changes elsewhere (realtime, another device), unless mid-edit.
  useEffect(() => {
    if (editing && isSet) return;
    setDay(savedDay);
    setWin(savedWin);
    if (!isSet) setEditing(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [savedDay, savedWin]);

  if (profile.subscription_status !== "active" || profile.visit_weekday === undefined) return null;

  const days = cadenceDays(profile.subscription_plan, plan?.cadence_days);
  const upcoming = nextVisit(jobs);
  const changed = day !== savedDay || win !== savedWin;

  const send = async (kind: "save" | "pause", p_weekday: number | null, p_window: string | null, p_paused: boolean, ok: string) => {
    setBusy(kind);
    setError(null);
    setNote(null);
    const { error: e } = await opsRpc("set_visit_preference", { p_weekday, p_window, p_paused });
    if (e) {
      setBusy(null);
      return setError(opsErrorMessage(e));
    }
    await onSaved();
    setBusy(null);
    setNote(ok);
    if (kind === "save") setEditing(false);
  };

  return (
    <Card className="overflow-hidden" aria-label="Your regular visits">
      <div className="flex items-start gap-3 p-4">
        <span className={clsx("flex h-11 w-11 shrink-0 items-center justify-center rounded-full", paused ? "bg-amber-100 text-amber-800" : "bg-brand-soft text-brand")}>
          {paused ? <PauseCircle className="h-5 w-5" /> : <Repeat className="h-5 w-5" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h2 className="text-[11px] font-extrabold uppercase tracking-wider text-ink-3">Your regular visits</h2>
            {paused && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-extrabold text-amber-900">Paused</span>}
          </div>
          <p className="font-extrabold leading-snug">{visitSummary(days, savedDay, savedWin)}</p>
          <p className="mt-0.5 text-sm text-ink-2">
            {paused
              ? "No new visits are scheduled while you're paused. Anything already booked stays booked."
              : isSet
                ? "We book each visit for you about two weeks ahead and let you know."
                : "Choose the day and time that suit you and we'll book each visit for you automatically."}
          </p>
        </div>
      </div>

      {upcoming && (
        <Link href={`/customer/jobs/${upcoming.id}`} className="flex min-h-14 items-center gap-3 border-t border-line px-4 py-3 transition active:bg-surface-2">
          <CalendarCheck className="h-5 w-5 shrink-0 text-brand" />
          <span className="min-w-0 flex-1">
            <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] font-bold uppercase tracking-wider text-ink-3">
              Next visit
              {upcoming.auto_generated && (
                <span className="rounded-full bg-violet-100 px-2 py-0.5 text-[10px] font-extrabold normal-case tracking-normal text-violet-800">Auto-scheduled</span>
              )}
            </span>
            <span className="block text-sm font-bold">{windowLabel(upcoming.scheduled_window, upcoming.scheduled_end)}</span>
          </span>
          <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
        </Link>
      )}

      {editing ? (
        <div className="space-y-4 border-t border-line p-4">
          <div>
            <p id="visit-day" className="mb-1.5 text-sm font-extrabold">Day of the week</p>
            <div role="group" aria-labelledby="visit-day" className="grid grid-cols-7 gap-1.5 max-[379px]:grid-cols-4">
              {WEEKDAYS.map((d) => (
                <button
                  key={d.id}
                  type="button"
                  aria-pressed={day === d.id}
                  aria-label={d.long}
                  disabled={!!busy}
                  onClick={() => setDay(d.id)}
                  className={clsx(
                    "flex h-11 items-center justify-center rounded-xl border-2 text-sm font-bold transition active:scale-95",
                    day === d.id ? "border-brand bg-brand text-white" : "border-line bg-white text-ink-2",
                  )}
                >
                  {d.short}
                </button>
              ))}
            </div>
          </div>
          <div>
            <div className="mb-1.5 flex items-baseline justify-between gap-2">
              <p id="visit-window" className="text-sm font-extrabold">Arrival window</p>
              <p className="text-xs font-medium text-ink-3">Eastern time</p>
            </div>
            <div role="group" aria-labelledby="visit-window" className="grid grid-cols-2 gap-1.5">
              {VISIT_WINDOWS.map((w) => (
                <button
                  key={w.key}
                  type="button"
                  aria-pressed={win === w.key}
                  disabled={!!busy}
                  onClick={() => setWin(w.key)}
                  className={clsx(
                    "flex h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-xl border-2 px-2 text-sm font-bold transition active:scale-95",
                    win === w.key ? "border-brand bg-brand-soft text-brand-dark" : "border-line bg-white text-ink-2",
                  )}
                >
                  {w.label} <span className="font-medium tabular-nums opacity-80">{w.hours}</span>
                </button>
              ))}
            </div>
          </div>
          <ErrorNote>{error}</ErrorNote>
          <div className="flex gap-2">
            {isSet && (
              <Button
                variant="secondary"
                className="shrink-0"
                disabled={!!busy}
                onClick={() => {
                  setDay(savedDay);
                  setWin(savedWin);
                  setError(null);
                  setEditing(false);
                }}
              >
                Cancel
              </Button>
            )}
            <Button
              className="min-w-0 flex-1"
              loading={busy === "save"}
              disabled={day === null || win === null || !changed || !!busy}
              onClick={() => send("save", day, win, paused, "Saved. We'll schedule your visits around this.")}
            >
              Save
            </Button>
          </div>
        </div>
      ) : (
        <div className="space-y-2 border-t border-line p-4">
          {note && (
            <p role="status" className="rounded-xl bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-900">
              {note}
            </p>
          )}
          <ErrorNote>{error}</ErrorNote>
          <div className="flex gap-2">
            <Button variant="secondary" className="min-w-0 flex-1 whitespace-nowrap px-3" disabled={!!busy} onClick={() => { setNote(null); setError(null); setEditing(true); }}>
              <CalendarClock className="h-4 w-4 shrink-0" /> Change
            </Button>
            <Button
              variant={paused ? "primary" : "secondary"}
              className="min-w-0 flex-1 whitespace-nowrap px-3"
              loading={busy === "pause"}
              disabled={!!busy}
              onClick={() =>
                send("pause", savedDay, savedWin, !paused, paused ? "Welcome back. Your visits are on again." : "Paused. Resume whenever you're ready.")
              }
            >
              {busy !== "pause" && (paused ? <PlayCircle className="h-4 w-4 shrink-0" /> : <PauseCircle className="h-4 w-4 shrink-0" />)}
              {paused ? "Resume" : "Pause"}
            </Button>
          </div>
        </div>
      )}
    </Card>
  );
}
