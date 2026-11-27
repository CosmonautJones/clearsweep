"use client";

import { useState } from "react";
import { Camera, Info, Plus, Trash2, X } from "lucide-react";
import { Card } from "@/components/ui";
import { PhotoCapture } from "@/components/PhotoCapture";

export interface RoomForm {
  key: string;
  room_name: string;
  customer_note: string;
  customer_photo_url: string | null;
}

export const QUICK_ROOMS = [
  "Kitchen",
  "Bathroom",
  "Bedroom",
  "Living Room",
  "Dining Room",
  "Office",
  "Laundry",
  "Hallway",
  "Garage",
] as const;

/** "Bedroom" → "Bedroom 2" (lowest free number) if the name is already used. */
export function uniqueRoomName(base: string, existing: string[]): string {
  const taken = new Set(existing.map((n) => n.trim().toLowerCase()));
  const clean = base.trim();
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let n = 2; ; n++) {
    const candidate = `${clean} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
}

let seq = 0;
export function newRoom(name: string, existing: string[]): RoomForm {
  seq += 1;
  return { key: `r${Date.now()}-${seq}`, room_name: uniqueRoomName(name, existing), customer_note: "", customer_photo_url: null };
}

export function RoomScopeStep({
  rooms,
  onRooms,
  layoutNotes,
  onLayoutNotes,
  prefilledFromBaseline,
}: {
  rooms: RoomForm[];
  onRooms: (updater: (prev: RoomForm[]) => RoomForm[]) => void;
  layoutNotes: string;
  onLayoutNotes: (v: string) => void;
  prefilledFromBaseline: boolean;
}) {
  const [custom, setCustom] = useState<string | null>(null);

  const add = (name: string) => {
    if (!name.trim()) return;
    onRooms((prev) => [...prev, newRoom(name, prev.map((r) => r.room_name))]);
  };
  const update = (key: string, patch: Partial<RoomForm>) =>
    onRooms((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const remove = (key: string) => onRooms((prev) => prev.filter((r) => r.key !== key));

  const missing = rooms.filter((r) => !r.customer_photo_url).length;

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-xl font-extrabold">Show us each room</h2>
        <p className="text-sm text-ink-2">
          Snap a quick photo of every room you want cleaned. Your crew sees exactly what they&apos;re walking into — no
          surprises on either side.
        </p>
      </div>

      {prefilledFromBaseline && (
        <p className="flex items-start gap-2 rounded-xl bg-brand-soft px-3 py-2 text-xs font-medium text-brand-dark">
          <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          Rooms prefilled from your Baseline Deep Clean. Add a fresh photo of each so the crew sees today&apos;s state.
        </p>
      )}

      <div>
        <p className="mb-2 text-sm font-bold">Quick add</p>
        <div className="flex flex-wrap gap-2">
          {QUICK_ROOMS.map((name) => (
            <button
              key={name}
              type="button"
              onClick={() => add(name)}
              className="flex h-10 items-center gap-1 rounded-full border border-line bg-white px-3.5 text-sm font-semibold text-ink-2 active:scale-95 hover:border-brand hover:text-brand"
            >
              <Plus className="h-3.5 w-3.5" /> {name}
            </button>
          ))}
          {custom === null ? (
            <button
              type="button"
              onClick={() => setCustom("")}
              className="flex h-10 items-center gap-1 rounded-full border border-dashed border-ink-3 bg-white px-3.5 text-sm font-semibold text-ink-2 active:scale-95"
            >
              <Plus className="h-3.5 w-3.5" /> Custom
            </button>
          ) : (
            <form
              className="flex w-full items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                add(custom);
                setCustom(null);
              }}
            >
              <input
                autoFocus
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                placeholder="e.g. Sunroom, Kids' playroom"
                maxLength={40}
                className="h-11 flex-1 rounded-full border border-line bg-white px-4 text-sm outline-none focus:border-brand"
              />
              <button
                type="submit"
                disabled={!custom.trim()}
                className="h-11 rounded-full bg-brand px-4 text-sm font-semibold text-white disabled:opacity-50"
              >
                Add
              </button>
              <button
                type="button"
                onClick={() => setCustom(null)}
                className="flex h-11 w-11 items-center justify-center rounded-full bg-surface-2"
                aria-label="Cancel custom room"
              >
                <X className="h-4 w-4" />
              </button>
            </form>
          )}
        </div>
      </div>

      {rooms.length === 0 ? (
        <div className="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-line bg-white px-6 py-10 text-center">
          <Camera className="h-8 w-8 text-ink-3" />
          <p className="font-semibold">No rooms yet</p>
          <p className="text-sm text-ink-3">Tap a room above to add it.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {rooms.map((room, i) => (
            <Card key={room.key} className="p-3.5">
              <div className="mb-2.5 flex items-center gap-2">
                <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-surface-2 text-xs font-bold">
                  {i + 1}
                </span>
                <input
                  value={room.room_name}
                  onChange={(e) => update(room.key, { room_name: e.target.value })}
                  aria-label="Room name"
                  maxLength={40}
                  className="min-w-0 flex-1 rounded-lg bg-transparent px-1 py-1 text-base font-bold outline-none focus:bg-surface-2"
                />
                <button
                  type="button"
                  onClick={() => remove(room.key)}
                  className="flex h-9 w-9 items-center justify-center rounded-full text-ink-3 hover:bg-red-50 hover:text-danger"
                  aria-label={`Remove ${room.room_name}`}
                >
                  <Trash2 className="h-4 w-4" />
                </button>
              </div>
              <PhotoCapture
                value={room.customer_photo_url}
                folder="scope"
                label={`Photo of ${room.room_name || "this room"}`}
                onUploaded={(url) => update(room.key, { customer_photo_url: url })}
              />
              {!room.customer_photo_url && (
                <p className="mt-1.5 text-xs font-medium text-warn">A photo is required for every room.</p>
              )}
              <textarea
                value={room.customer_note}
                onChange={(e) => update(room.key, { customer_note: e.target.value })}
                placeholder="Focus areas or notes (e.g. grease on stovetop, skip the desk)"
                rows={2}
                maxLength={300}
                className="mt-2.5 w-full resize-none rounded-xl border border-line bg-white px-3 py-2 text-sm outline-none focus:border-brand"
              />
            </Card>
          ))}
        </div>
      )}

      <div>
        <label htmlFor="layout" className="mb-1.5 block text-sm font-bold">
          Home layout notes
        </label>
        <textarea
          id="layout"
          value={layoutNotes}
          onChange={(e) => onLayoutNotes(e.target.value)}
          placeholder="Entry instructions, pets, parking, lockbox code…"
          rows={3}
          maxLength={500}
          className="w-full resize-none rounded-2xl border border-line bg-white px-3 py-2.5 text-sm outline-none focus:border-brand"
        />
      </div>

      {rooms.length > 0 && missing > 0 && (
        <p className="text-center text-xs text-ink-3">
          {missing} room{missing === 1 ? "" : "s"} still need{missing === 1 ? "s" : ""} a photo
        </p>
      )}
    </div>
  );
}
