"use client";

import { useState } from "react";
import clsx from "clsx";
import { AlertTriangle, Camera, Check, ChevronDown, MessageSquareQuote } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { StageBadge, StagedPhoto } from "@/components/ui/Stage";
import { PhotoCapture } from "@/components/PhotoCapture";
import { errMsg } from "@/lib/format";
import type { Checkpoint, JobPhoto, JobRoom } from "@/lib/types";
import { addJobPhoto, updateCheckpoints, updateRoom } from "./crewActions";
import { checkpointsDone } from "./crewData";
import { PhotoImg } from "@/components/ui/PhotoImg";

export type RoomPatch = Partial<Pick<JobRoom, "crew_before_photo_url" | "crew_after_photo_url" | "is_completed" | "checkpoints">>;

function StageChip({ on, stage, children }: { on: boolean; stage: "before" | "after"; children: React.ReactNode }) {
  return (
    <span
      className={clsx(
        "rounded px-1.5 py-0.5 text-[10px] font-bold",
        on ? (stage === "before" ? "bg-amber-100 text-amber-800" : "bg-emerald-100 text-emerald-800") : "bg-surface-2 text-ink-3",
      )}
    >
      {on ? "✓" : "•"} {children}
    </span>
  );
}

/**
 * Room card for the active-job checklist: customer photo + note, tap-to-toggle checkpoints,
 * Before/After overview shots, optional guided detail shots per checkpoint, Mark complete.
 */
export function RoomTaskCard({
  room,
  index,
  open,
  onToggle,
  editable,
  touchUp,
  photos,
  onChanged,
  onPhotoAdded,
}: {
  room: JobRoom;
  index: number;
  open: boolean;
  onToggle: () => void;
  /** Uploads / checkpoint edits allowed (in_progress, touch_up, scope_adjustment_pending). */
  editable: boolean;
  /** Job is in touch_up (flagged rooms get the orange banner). */
  touchUp: boolean;
  /** job_photos rows for this room. */
  photos: JobPhoto[];
  /** Optimistic local patch; the page also refetches via Realtime. */
  onChanged: (roomId: string, patch: RoomPatch) => void;
  onPhotoAdded: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showDetail, setShowDetail] = useState(false);
  const hasBefore = !!room.crew_before_photo_url;
  const hasAfter = !!room.crew_after_photo_url;
  /** Customer flagged this room in the walk-through (banner + re-shoot prompt). */
  const flagged = touchUp && room.flagged;
  /** Flagged and not yet re-completed by the crew. */
  const needsFix = flagged && !room.is_completed;
  const cps = room.checkpoints;
  const cpDone = checkpointsDone(cps);
  const customerShots = photos.filter((p) => p.stage === "customer");
  const crewShots = photos.filter((p) => p.stage !== "customer");

  const setCompleted = async (completed: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await updateRoom(room.id, { p_completed: completed });
      onChanged(room.id, { is_completed: completed });
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  const toggleCheckpoint = async (i: number) => {
    if (!editable) return;
    const prev = cps;
    const next: Checkpoint[] = cps.map((c, k) => (k === i ? { ...c, done: !c.done } : c));
    onChanged(room.id, { checkpoints: next });
    setError(null);
    try {
      await updateCheckpoints(room.id, next);
    } catch (e) {
      onChanged(room.id, { checkpoints: prev });
      setError(errMsg(e));
    }
  };

  const detailRows: (string | null)[] = cps.length ? cps.map((c) => c.label) : [null];

  return (
    <div
      className={clsx(
        "overflow-hidden rounded-2xl border bg-card shadow-card transition",
        needsFix ? "border-orange-300 ring-1 ring-orange-200" : room.is_completed ? "border-emerald-300" : "border-line/60",
      )}
    >
      <button onClick={onToggle} className="flex w-full items-center gap-3 px-3.5 py-3 text-left" aria-expanded={open}>
        <div className="relative h-14 w-14 shrink-0 overflow-hidden rounded-xl bg-surface-2">
          {(room.crew_after_photo_url || room.crew_before_photo_url || room.customer_photo_url) && (
            <PhotoImg
              src={(room.crew_after_photo_url || room.crew_before_photo_url || room.customer_photo_url)!}
              alt=""
              className="h-full w-full object-cover"
            />
          )}
          <span
            className={clsx(
              "absolute left-1 top-1 flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-extrabold shadow",
              room.is_completed ? "bg-emerald-600 text-white" : "bg-card text-ink",
            )}
          >
            {room.is_completed ? <Check className="h-3 w-3" strokeWidth={3} /> : index + 1}
          </span>
        </div>
        <div className="min-w-0 flex-1">
          {/* flex-wrap: the status chip drops under a long room name instead of truncating it on narrow phones */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
            <span className={clsx("min-w-0 truncate font-extrabold", room.is_completed && "text-ink-2")}>{room.room_name}</span>
            {needsFix && (
              <span className="shrink-0 rounded-full bg-orange-100 px-2 py-0.5 text-[10px] font-extrabold text-orange-800">Touch-up</span>
            )}
            {room.is_completed && (
              <span className="shrink-0 rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-extrabold text-emerald-800">
                {flagged ? "Touched up" : "Verified"}
              </span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-1">
            <StageChip on={hasBefore} stage="before">
              Before
            </StageChip>
            <StageChip on={hasAfter} stage="after">
              After
            </StageChip>
            {cps.length > 0 && (
              <span className={clsx("text-[11px] font-semibold", cpDone === cps.length ? "text-emerald-700" : "text-ink-3")}>
                · {cpDone}/{cps.length} checks
              </span>
            )}
          </div>
        </div>
        <ChevronDown className={clsx("h-5 w-5 shrink-0 text-ink-3 transition", open && "rotate-180")} />
      </button>

      {open && (
        <div className="space-y-4 border-t border-line/70 px-3.5 pb-4 pt-3">
          {flagged && (
            <div className={clsx("flex gap-2 rounded-xl px-3 py-2.5 text-sm text-white", needsFix ? "bg-orange-500" : "bg-orange-400/80")}>
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <div>
                <p className="font-extrabold">Touch-up requested</p>
                <p className="mt-0.5 text-white/90">{room.flag_note ? `“${room.flag_note}”` : "The customer flagged this room."}</p>
                <p className="mt-1 text-xs text-white/80">Fix it, then re-shoot the After photo.</p>
              </div>
            </div>
          )}

          {/* Customer's scope photo + note */}
          <div>
            <StagedPhoto src={room.customer_photo_url} stage="customer" alt={`${room.room_name} (customer photo)`} />
            <p className="mt-2 flex gap-1.5 text-sm text-ink-2">
              <MessageSquareQuote className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
              {room.customer_note ? `“${room.customer_note}”` : <span className="text-ink-3">No notes for this room.</span>}
            </p>
            {customerShots.length > 0 && (
              <div className="mt-2 flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]">
                {customerShots.map((p) => (
                  <div key={p.id} className="w-20 shrink-0">
                    <StagedPhoto src={p.url} stage="customer" alt={p.checkpoint ?? "Detail"} className="rounded-lg" />
                    <div className="mt-0.5 truncate text-[10px] font-semibold text-ink-3">{p.checkpoint ?? "Detail"}</div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Checkpoints */}
          {cps.length > 0 && (
            <div>
              <div className="mb-1.5 flex items-center justify-between">
                <span className="text-[11px] font-bold uppercase tracking-wide text-ink-3">Checklist</span>
                <span className="text-[11px] font-semibold text-ink-3">
                  {cpDone}/{cps.length}
                </span>
              </div>
              <ul className="space-y-1.5">
                {cps.map((c, i) => (
                  <li key={c.label}>
                    <button
                      type="button"
                      role="checkbox"
                      aria-checked={c.done}
                      disabled={!editable}
                      onClick={() => toggleCheckpoint(i)}
                      className={clsx(
                        "flex min-h-11 w-full items-center gap-3 rounded-xl border px-3 py-2 text-left text-sm font-semibold transition active:scale-[0.99] disabled:active:scale-100",
                        c.done ? "border-emerald-200 bg-emerald-50 text-emerald-900" : "border-line bg-card text-ink",
                      )}
                    >
                      <span
                        className={clsx(
                          "flex h-6 w-6 shrink-0 items-center justify-center rounded-md border-2",
                          c.done ? "border-emerald-600 bg-emerald-600 text-white" : "border-line",
                        )}
                      >
                        {c.done && <Check className="h-4 w-4" strokeWidth={3} />}
                      </span>
                      <span className={clsx(c.done && "line-through decoration-emerald-600/50")}>{c.label}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* Overview Before / After */}
          <div className="grid grid-cols-2 gap-2">
            <div>
              <StageBadge stage="before" className="mb-1" />
              <PhotoCapture
                value={room.crew_before_photo_url}
                folder="before"
                label="Before photo"
                disabled={!editable}
                onUploaded={async (url) => {
                  await updateRoom(room.id, { p_before_url: url });
                  onChanged(room.id, { crew_before_photo_url: url });
                }}
              />
            </div>
            <div>
              <StageBadge stage="after" className="mb-1">
                {flagged ? "New After" : "After"}
              </StageBadge>
              <PhotoCapture
                value={room.crew_after_photo_url}
                folder="after"
                label={flagged ? "Re-shoot After" : "After photo"}
                disabled={!editable}
                className={clsx(needsFix && "rounded-xl ring-2 ring-orange-400")}
                onUploaded={async (url) => {
                  await updateRoom(room.id, { p_after_url: url });
                  onChanged(room.id, { crew_after_photo_url: url });
                }}
              />
            </div>
          </div>

          {/* Optional guided detail shots */}
          <div className="rounded-xl bg-surface px-3 py-2">
            <button
              type="button"
              onClick={() => setShowDetail((v) => !v)}
              className="flex w-full items-center justify-between py-1 text-sm font-bold text-ink-2"
              aria-expanded={showDetail}
            >
              <span className="flex items-center gap-1.5">
                <Camera className="h-4 w-4 text-ink-3" /> Detail shots
                <span className="font-semibold text-ink-3">
                  · optional{crewShots.length ? ` · ${crewShots.length} taken` : ""}
                </span>
              </span>
              <ChevronDown className={clsx("h-4 w-4 text-ink-3 transition", showDetail && "rotate-180")} />
            </button>
            {showDetail && (
              <div className="mt-2 space-y-3 pb-1">
                {detailRows.map((label) => {
                  const mine = crewShots.filter((p) => (p.checkpoint ?? null) === label);
                  return (
                    <div key={label ?? "_general"}>
                      <div className="mb-1 text-xs font-bold text-ink-2">{label ?? "General"}</div>
                      <div className="flex gap-2 overflow-x-auto pb-1 [scrollbar-width:none]">
                        {mine.map((p) => (
                          <StagedPhoto
                            key={p.id}
                            src={p.url}
                            stage={p.stage as "before" | "after"}
                            alt={`${label ?? room.room_name} ${p.stage}`}
                            className="w-20 shrink-0 rounded-lg"
                          />
                        ))}
                        {editable &&
                          (["before", "after"] as const).map((stage) => (
                            <PhotoCapture
                              key={stage}
                              folder={`detail-${stage}`}
                              label={stage === "before" ? "+ Before" : "+ After"}
                              className="w-20 shrink-0 [&_span]:text-[11px]"
                              onUploaded={async (url) => {
                                await addJobPhoto(room.id, stage, label, url);
                                onPhotoAdded();
                              }}
                            />
                          ))}
                        {!editable && mine.length === 0 && <span className="text-xs text-ink-3">None</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          <ErrorNote>{error}</ErrorNote>

          {editable &&
            (room.is_completed ? (
              <div className="flex items-center justify-between rounded-xl bg-emerald-50 px-3 py-2">
                <span className="flex items-center gap-1.5 text-sm font-bold text-emerald-800">
                  <Check className="h-4 w-4" strokeWidth={3} /> Room complete
                </span>
                <Button variant="ghost" size="sm" loading={busy} onClick={() => setCompleted(false)}>
                  Undo
                </Button>
              </div>
            ) : (
              <>
                <Button
                  full
                  variant={hasAfter && (flagged || hasBefore) ? "primary" : "secondary"}
                  disabled={!hasAfter || (!flagged && !hasBefore)}
                  loading={busy}
                  onClick={() => setCompleted(true)}
                >
                  <Check className="h-4 w-4" /> Mark room complete
                </Button>
                {(!hasAfter || (!flagged && !hasBefore)) && (
                  <p className="text-center text-xs text-ink-3">
                    {!flagged && !hasBefore && !hasAfter
                      ? "Add a Before and an After photo to complete this room."
                      : !flagged && !hasBefore
                        ? "Add a Before photo to complete this room."
                        : "Add an After photo to complete this room."}
                  </p>
                )}
                {hasAfter && cps.length > 0 && cpDone < cps.length && (
                  <p className="text-center text-xs text-ink-3">
                    {cps.length - cpDone} checklist item{cps.length - cpDone === 1 ? "" : "s"} still open.
                  </p>
                )}
              </>
            ))}
        </div>
      )}
    </div>
  );
}
