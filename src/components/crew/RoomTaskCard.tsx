"use client";

import { useState } from "react";
import clsx from "clsx";
import { Check, ChevronDown, MessageSquareQuote } from "lucide-react";
import { Button, ErrorNote, Photo } from "@/components/ui";
import { PhotoCapture } from "@/components/PhotoCapture";
import { supabase } from "@/lib/supabase";
import { errMsg } from "@/lib/format";
import type { JobRoom } from "@/lib/types";

type RoomPatch = Partial<Pick<JobRoom, "crew_before_photo_url" | "crew_after_photo_url" | "is_completed">>;

async function updateRoom(roomId: string, args: { p_before_url?: string; p_after_url?: string; p_completed?: boolean }) {
  const { error } = await supabase().rpc("crew_update_room", { p_room_id: roomId, ...args });
  if (error) throw error;
}

/** Room checklist row: customer's photo + note, Before / After capture, Mark complete. */
export function RoomTaskCard({
  room,
  index,
  open,
  onToggle,
  editable,
  onChanged,
}: {
  room: JobRoom;
  index: number;
  open: boolean;
  onToggle: () => void;
  /** Uploads allowed (job is in_progress / scope_adjustment_pending). */
  editable: boolean;
  /** Optimistic local patch; the page also refetches via Realtime. */
  onChanged: (roomId: string, patch: RoomPatch) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hasBefore = !!room.crew_before_photo_url;
  const hasAfter = !!room.crew_after_photo_url;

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

  return (
    <div
      className={clsx(
        "overflow-hidden rounded-2xl border bg-white shadow-card transition",
        room.is_completed ? "border-brand/40" : "border-line/60",
      )}
    >
      <button onClick={onToggle} className="flex w-full items-center gap-3 px-4 py-3 text-left" aria-expanded={open}>
        <span
          className={clsx(
            "flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-sm font-extrabold",
            room.is_completed ? "bg-brand text-white" : "bg-surface-2 text-ink-2",
          )}
        >
          {room.is_completed ? <Check className="h-4 w-4" strokeWidth={3} /> : index + 1}
        </span>
        <div className="min-w-0 flex-1">
          <div className={clsx("truncate font-bold", room.is_completed && "text-ink-2")}>{room.room_name}</div>
          <div className="mt-0.5 flex gap-1.5 text-[11px] font-semibold">
            <span className={hasBefore ? "text-brand" : "text-ink-3"}>{hasBefore ? "✓" : "○"} Before</span>
            <span className={hasAfter ? "text-brand" : "text-ink-3"}>{hasAfter ? "✓" : "○"} After</span>
            {room.is_completed && <span className="text-brand">· Done</span>}
          </div>
        </div>
        <ChevronDown className={clsx("h-5 w-5 shrink-0 text-ink-3 transition", open && "rotate-180")} />
      </button>

      {open && (
        <div className="space-y-3 border-t border-line/70 px-4 pb-4 pt-3">
          <div>
            <Photo src={room.customer_photo_url} alt={`${room.room_name} (customer photo)`} label="Customer photo" />
            <p className="mt-2 flex gap-1.5 text-sm text-ink-2">
              <MessageSquareQuote className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
              {room.customer_note ? `“${room.customer_note}”` : <span className="text-ink-3">No notes for this room.</span>}
            </p>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div>
              <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-ink-3">Before</div>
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
              <div className="mb-1 text-[11px] font-bold uppercase tracking-wide text-ink-3">After</div>
              <PhotoCapture
                value={room.crew_after_photo_url}
                folder="after"
                label="After photo"
                disabled={!editable}
                onUploaded={async (url) => {
                  await updateRoom(room.id, { p_after_url: url });
                  onChanged(room.id, { crew_after_photo_url: url });
                }}
              />
            </div>
          </div>

          <ErrorNote>{error}</ErrorNote>

          {editable &&
            (room.is_completed ? (
              <div className="flex items-center justify-between rounded-xl bg-brand-soft px-3 py-2">
                <span className="flex items-center gap-1.5 text-sm font-bold text-brand-dark">
                  <Check className="h-4 w-4" strokeWidth={3} /> Room complete
                </span>
                <Button variant="ghost" size="sm" loading={busy} onClick={() => setCompleted(false)}>
                  Undo
                </Button>
              </div>
            ) : (
              <>
                <Button full variant={hasAfter ? "primary" : "secondary"} disabled={!hasAfter} loading={busy} onClick={() => setCompleted(true)}>
                  <Check className="h-4 w-4" /> Mark room complete
                </Button>
                {!hasAfter && <p className="text-center text-xs text-ink-3">Upload an After photo to complete this room.</p>}
              </>
            ))}
        </div>
      )}
    </div>
  );
}
