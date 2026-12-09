"use client";

import { useEffect, useState } from "react";
import clsx from "clsx";
import { ClipboardCheck, ThumbsUp, Timer, Wrench } from "lucide-react";
import { Button, Card, ErrorNote } from "@/components/ui";
import { CompareSlider, StagedPhoto } from "@/components/ui/Stage";
import { supabase } from "@/lib/supabase";
import { errMsg, money } from "@/lib/format";
import { num, type FinalizeSummary, type Job, type JobPhoto, type JobRoom } from "@/lib/types";
import { ActionBar } from "../booking/ActionBar";
import { balanceOf } from "../data";
import { DetailStrip, PhotoViewer, type Viewer } from "./RoomFeed";

/** "Auto-approves in 23 h if you do nothing", ticking once a minute. */
export function useAutoApproveLabel(at: string | null) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  if (!at) return null;
  const ms = new Date(at).getTime() - now;
  if (ms <= 0) return "Auto-approving now";
  const total = Math.max(1, Math.ceil(ms / 60_000));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `Auto-approves in ${h >= 1 ? `${h} h${h < 6 ? ` ${m} m` : ""}` : `${m} min`} if you do nothing`;
}

type Decision = { flag: boolean; note: string };

/**
 * Digital walk-through (status pending_review): Before → After per room, Looks great / Needs touch-up,
 * then approve (balance charged) or send flagged rooms back to the crew.
 * Renders a fixed bottom ActionBar: the page must end with <ActionBarSpacer /> while this is shown.
 */
const TOUCHUP_CHIPS = ["Missed spot", "Streaks on glass", "Floor needs pass", "Dust remaining"];

export function WalkThrough({
  job,
  rooms,
  photos,
  baselinePhotos,
  onApproved,
  onFlagged,
}: {
  job: Job;
  rooms: JobRoom[];
  photos: Map<string, JobPhoto[]>;
  baselinePhotos?: Map<string, string>;
  onApproved: (s: FinalizeSummary) => void;
  onFlagged: (n: number) => void;
}) {
  const [decisions, setDecisions] = useState<Record<string, Decision>>({});
  const [busy, setBusy] = useState<"approve" | "flag" | null>(null);
  const [confirmApprove, setConfirmApprove] = useState(false);
  const [compareBaseline, setCompareBaseline] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [viewer, setViewer] = useState<Viewer>(null);
  const countdown = useAutoApproveLabel(job.auto_approve_at);

  const hasBaseline = !!baselinePhotos && baselinePhotos.size > 0 && job.booking_type !== "baseline_deep";
  const flagged = rooms.filter((r) => decisions[r.id]?.flag);
  const missingFlagNote = flagged.some((r) => !(decisions[r.id]?.note ?? "").trim());
  const balance = balanceOf(job);
  const set = (id: string, patch: Partial<Decision>) => {
    setConfirmApprove(false);
    setDecisions((d) => ({ ...d, [id]: { ...(d[id] ?? { flag: false, note: "" }), ...patch } }));
  };

  const approve = async () => {
    setBusy("approve");
    setError(null);
    const { data, error: e } = await supabase().rpc("review_job", { p_job_id: job.id, p_approve: true });
    setBusy(null);
    if (e || !data) return setError(errMsg(e ?? "Couldn't approve"));
    const s = data as FinalizeSummary;
    onApproved({ ...s, balance_charged: num(s.balance_charged), credits_added: num(s.credits_added) });
  };

  const requestTouchUp = async () => {
    if (missingFlagNote) {
      setError("Add a quick note (or tap a chip) explaining what needs a touch-up.");
      return;
    }
    setBusy("flag");
    setError(null);
    const { data, error: e } = await supabase().rpc("review_job", {
      p_job_id: job.id,
      p_approve: false,
      p_flags: flagged.map((r) => ({ room_id: r.id, note: decisions[r.id]?.note.trim() ?? "" })),
    });
    setBusy(null);
    if (e) return setError(errMsg(e));
    onFlagged(num((data as { flagged_rooms?: number } | null)?.flagged_rooms ?? flagged.length));
  };

  return (
    <>
      <Card className="overflow-hidden border-2 border-violet-300">
        <div className="bg-violet-600 p-4 text-white">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="flex items-center gap-2 text-lg font-extrabold">
              <ClipboardCheck className="h-5 w-5" /> Walk through your home
            </p>
            {hasBaseline && (
              <button
                type="button"
                aria-pressed={compareBaseline}
                onClick={() => setCompareBaseline((v) => !v)}
                className="rounded-full bg-white/20 px-3 py-1 text-xs font-bold text-white hover:bg-white/30"
              >
                {compareBaseline ? "Showing: Baseline vs After" : "Compare to Baseline"}
              </button>
            )}
          </div>
          <p className="mt-0.5 text-sm text-white/85">
            Your crew finished. Slide each room from {compareBaseline ? "Baseline" : "Before"} to After, then approve or ask for a touch-up.
          </p>
          {/* rounded-xl (not a full pill) so it still looks right when it wraps on narrow phones */}
          {countdown && (
            <p className="mt-2 inline-flex items-start gap-1.5 rounded-xl bg-white/15 px-2.5 py-1 text-xs font-bold">
              <Timer className="mt-px h-3.5 w-3.5 shrink-0" /> {countdown}
            </p>
          )}
        </div>

        <div className="divide-y divide-line">
          {rooms.map((room) => {
            const d = decisions[room.id];
            const basePhoto = baselinePhotos?.get(room.room_name.trim().toLowerCase()) ?? null;
            const leftPhoto = compareBaseline && basePhoto ? basePhoto : room.crew_before_photo_url;
            const leftStage = compareBaseline && basePhoto ? "baseline" : "before";
            const after = room.crew_after_photo_url;
            const doneChecks = (room.checkpoints ?? []).filter((c) => c.done).length;
            const totalChecks = (room.checkpoints ?? []).length;
            return (
              <div key={room.id} className="space-y-2.5 p-3.5">
                <div className="flex items-center justify-between gap-2">
                  <p className="font-extrabold">{room.room_name}</p>
                  {totalChecks > 0 && (
                    <span className="text-xs font-semibold text-ink-3">
                      {doneChecks}/{totalChecks} checkpoints
                    </span>
                  )}
                </div>
                {leftPhoto && after ? (
                  <CompareSlider left={leftPhoto} right={after} leftStage={leftStage} rightStage="after" />
                ) : (
                  <StagedPhoto
                    src={after}
                    stage="after"
                    alt={`${room.room_name} after`}
                    onClick={after ? () => setViewer({ src: after, title: `${room.room_name} · After` }) : undefined}
                  />
                )}
                <DetailStrip photos={photos.get(room.id)} roomName={room.room_name} onOpen={setViewer} stages={["before", "after"]} />
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    aria-pressed={!d?.flag}
                    onClick={() => set(room.id, { flag: false })}
                    className={clsx(
                      "flex h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border-2 px-2 text-sm font-extrabold transition active:scale-[0.98] max-[379px]:text-[13px]",
                      !d?.flag ? "border-emerald-600 bg-emerald-50 text-emerald-800" : "border-line bg-card text-ink-2",
                    )}
                  >
                    <ThumbsUp className="h-4 w-4 shrink-0" /> Looks great
                  </button>
                  <button
                    type="button"
                    aria-pressed={!!d?.flag}
                    onClick={() => set(room.id, { flag: true })}
                    className={clsx(
                      "flex h-11 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border-2 px-2 text-sm font-extrabold transition active:scale-[0.98] max-[379px]:text-[13px]",
                      d?.flag ? "border-orange-500 bg-orange-50 text-orange-800" : "border-line bg-card text-ink-2",
                    )}
                  >
                    <Wrench className="h-4 w-4 shrink-0" />
                    <span className="max-[359px]:hidden">Needs touch-up</span>
                    <span className="min-[360px]:hidden">Touch-up</span>
                  </button>
                </div>
                {d?.flag && (
                  <div className="space-y-2">
                    <div className="flex flex-wrap gap-1.5">
                      {TOUCHUP_CHIPS.map((chip) => (
                        <button
                          key={chip}
                          type="button"
                          onClick={() => set(room.id, { note: d.note ? `${d.note}; ${chip}` : chip })}
                          className="rounded-full border border-orange-300 bg-orange-50 px-2.5 py-1 text-xs font-semibold text-orange-900 hover:bg-orange-100"
                        >
                          + {chip}
                        </button>
                      ))}
                    </div>
                    <textarea
                      value={d.note}
                      onChange={(e) => set(room.id, { note: e.target.value })}
                      placeholder="What needs another pass? (required, e.g. streaks on the mirror)"
                      aria-label={`Touch-up note for ${room.room_name}`}
                      rows={2}
                      maxLength={300}
                      className="w-full resize-none rounded-xl border-2 border-orange-200 bg-card px-3 py-2 text-sm outline-none focus:border-orange-400"
                    />
                  </div>
                )}
              </div>
            );
          })}
        </div>
        {error && (
          <div className="px-3.5 pb-3.5">
            <ErrorNote>{error}</ErrorNote>
          </div>
        )}
      </Card>

      <ActionBar
        hint={
          flagged.length
            ? "Your crew comes back to fix the flagged rooms. A new review window starts after the crew resubmits."
            : balance > 0
              ? `Deposit ${money(job.deposit_amount)} already paid`
              : "Nothing left to pay"
        }
      >
        {flagged.length ? (
          <>
            <Button variant="secondary" size="lg" className="shrink-0 px-4" disabled={!!busy} onClick={() => setDecisions({})}>
              Clear
            </Button>
            <Button
              variant="dark"
              size="lg"
              className="min-w-0 flex-1 whitespace-nowrap px-4"
              loading={busy === "flag"}
              onClick={requestTouchUp}
              aria-label={`Request touch-up (${flagged.length} room${flagged.length === 1 ? "" : "s"})`}
            >
              Request touch-up
              <span className="max-[399px]:hidden">
                {" "}
                ({flagged.length} room{flagged.length === 1 ? "" : "s"})
              </span>
              <span className="flex h-6 min-w-6 items-center justify-center rounded-full bg-white/20 px-1.5 text-sm min-[400px]:hidden">
                {flagged.length}
              </span>
            </Button>
          </>
        ) : confirmApprove ? (
          <>
            <Button variant="secondary" size="lg" className="shrink-0 px-4" disabled={!!busy} onClick={() => setConfirmApprove(false)}>
              Back
            </Button>
            <Button size="lg" className="min-w-0 flex-1" loading={busy === "approve"} onClick={approve}>
              {balance > 0 ? `Confirm & pay ${money(balance)}` : "Confirm approval"}
            </Button>
          </>
        ) : (
          <Button size="lg" full loading={busy === "approve"} onClick={() => setConfirmApprove(true)}>
            {balance > 0 ? `Approve & pay balance ${money(balance)}` : "Approve clean"}
          </Button>
        )}
      </ActionBar>

      <PhotoViewer viewer={viewer} onClose={() => setViewer(null)} />
    </>
  );
}
