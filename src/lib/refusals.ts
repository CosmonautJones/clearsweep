// The refusals the database added in 0.8.1 (migration 23), read from an RPC error so a screen can do
// more than print the sentence: link to the clashing clean, offer "cancel instead", name the rooms.
// An older database never raises these codes, so every screen keeps working exactly as before.
import { SERVICE_ZONE } from "./schedule";

type Err = { code?: unknown; message?: unknown; details?: unknown };
const asErr = (e: unknown): Err => (e && typeof e === "object" ? (e as Err) : {});
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (v: unknown, fallback: string) => (typeof v === "string" && v.trim() ? v.trim() : fallback);

export type Refusal =
  /** CS012: the cleaner already holds a clean whose arrival window overlaps. */
  | { kind: "overlap"; message: string; otherJobId: string | null }
  /** CS013: a no-show can only be recorded once the arrival window has started. */
  | { kind: "too_early"; message: string }
  /** CS014: rooms still need a Before and / or an After photo (room ids). */
  | { kind: "photos"; message: string; before: string[]; after: string[] };

const ids = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/** The 0.8.1 refusal an error stands for, or null for anything else. */
export function refusalOf(error: unknown): Refusal | null {
  const { code, message, details } = asErr(error);
  if (code === "CS012") {
    const other = typeof details === "string" ? details.trim() : "";
    return { kind: "overlap", message: text(message, "This cleaner already has a clean in this arrival window."), otherJobId: UUID.test(other) ? other : null };
  }
  if (code === "CS013") return { kind: "too_early", message: text(message, "A no-show can only be recorded once the arrival window has started.") };
  if (code === "CS014") {
    let d: { before?: unknown; after?: unknown } = {};
    try {
      d = typeof details === "string" ? JSON.parse(details) : ((details as typeof d) ?? {});
    } catch {
      d = {};
    }
    return { kind: "photos", message: text(message, "Every room needs a Before and an After photo before you submit."), before: ids(d?.before), after: ids(d?.after) };
  }
  return null;
}

/** A no-show can be recorded from the start of the arrival window (the database's rule, checked here first). */
export const noShowTooEarly = (job: { scheduled_window: string }, now = Date.now()) => now < new Date(job.scheduled_window).getTime();

/** "Thu, Dec 10 at 8:00 AM": when the arrival window starts, for "you can record this from …". */
export function windowStartLabel(iso: string): string {
  const d = new Date(iso);
  const day = d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: SERVICE_ZONE });
  const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", timeZone: SERVICE_ZONE });
  return `${day} at ${time}`;
}

interface RoomPhotos {
  id: string;
  room_name: string;
  crew_before_photo_url?: string | null;
  crew_after_photo_url?: string | null;
}

/**
 * Which rooms still need a photo before the clean can be submitted. A Before photo is the room's own
 * one or any extra "before" shot of the room; it is not asked for again when re-submitting after a
 * touch-up (the room is already clean). Mirrors `submit_job`.
 */
export function missingPhotos<R extends RoomPhotos>(rooms: R[], extraBefore: (roomId: string) => boolean, status: string): { before: R[]; after: R[] } {
  return {
    before: status === "touch_up" ? [] : rooms.filter((r) => !r.crew_before_photo_url && !extraBefore(r.id)),
    after: rooms.filter((r) => !r.crew_after_photo_url),
  };
}

/** "Before photo needed: Kitchen, Bathroom 1" */
export const photoHint = (stage: "Before" | "After", rooms: { room_name: string }[]) =>
  rooms.length ? `${stage} photo needed: ${rooms.map((r) => r.room_name).join(", ")}` : null;
