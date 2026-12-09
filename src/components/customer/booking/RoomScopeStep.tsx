"use client";

import { useRef, useState } from "react";
import clsx from "clsx";
import { Camera, Info, Loader2, Plus, Trash2, X } from "lucide-react";
import { Card } from "@/components/ui";
import { StageBadge } from "@/components/ui/Stage";
import { PhotoCapture } from "@/components/PhotoCapture";
import { useAuth } from "@/components/providers/AuthProvider";
import { demoRoomImage } from "@/lib/demoPhotos";
import { IS_DEMO } from "@/lib/mode";
import { uploadPhoto } from "@/lib/photos";
import { errMsg } from "@/lib/format";
import type { RoomDraft, RoomType } from "@/lib/types";
import { QUICK_ROOMS, ROOM_CHECKPOINTS, ROOM_TYPE_LABEL, guessRoomType, uniqueRoomName } from "../rooms";
import { FieldLabel, Notice } from "./Controls";
import { PhotoImg } from "@/components/ui/PhotoImg";

export const MAX_ROOMS = 20;

export interface RoomForm {
  key: string;
  room_name: string;
  room_type: RoomType;
  customer_note: string;
  customer_photo_url: string | null;
  /** checkpoint label → photo url */
  details: Record<string, string>;
}

let seq = 0;
export function newRoom(name: string, type: RoomType, existing: string[]): RoomForm {
  seq += 1;
  return {
    key: `r${Date.now()}-${seq}`,
    room_name: uniqueRoomName(name, existing),
    room_type: type,
    customer_note: "",
    customer_photo_url: null,
    details: {},
  };
}

export function toRoomDrafts(rooms: RoomForm[]): RoomDraft[] {
  return rooms.map((r) => {
    const valid = new Set(ROOM_CHECKPOINTS[r.room_type]);
    const detail_photos = Object.entries(r.details)
      .filter(([cp, url]) => valid.has(cp) && url)
      .map(([checkpoint, url]) => ({ checkpoint, url }));
    return {
      room_name: r.room_name.trim(),
      room_type: r.room_type,
      customer_note: r.customer_note.trim(),
      customer_photo_url: r.customer_photo_url,
      ...(detail_photos.length ? { detail_photos } : {}),
    };
  });
}

const TYPES = Object.keys(ROOM_TYPE_LABEL) as RoomType[];

export function RoomScopeStep({
  rooms,
  onRooms,
  layoutNotes,
  onLayoutNotes,
  prefilledFromBaseline,
  seededFrom = null,
}: {
  rooms: RoomForm[];
  onRooms: (updater: (prev: RoomForm[]) => RoomForm[]) => void;
  layoutNotes: string;
  onLayoutNotes: (v: string) => void;
  prefilledFromBaseline: boolean;
  /** Set when the list was started from the bed and bath counts on step 1. */
  seededFrom?: { bedrooms: number; bathrooms: number } | null;
}) {
  const [custom, setCustom] = useState<string | null>(null);
  const full = rooms.length >= MAX_ROOMS;

  const add = (name: string, type: RoomType) => {
    if (!name.trim() || full) return;
    onRooms((prev) => [...prev, newRoom(name, type, prev.map((r) => r.room_name))]);
  };
  const update = (key: string, patch: Partial<RoomForm>) =>
    onRooms((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));
  const setDetail = (key: string, cp: string, url: string | null) =>
    onRooms((prev) =>
      prev.map((r) => {
        if (r.key !== key) return r;
        const details = { ...r.details };
        if (url) details[cp] = url;
        else delete details[cp];
        return { ...r, details };
      }),
    );
  const remove = (key: string) => onRooms((prev) => prev.filter((r) => r.key !== key));

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-extrabold">Check your rooms</h2>
        <p className="text-sm text-ink-2">
          Remove any room you want skipped and add any we missed. A photo of each room is optional but helps your
          cleaner arrive ready.
        </p>
      </div>

      <Notice tone="sky">
        <span className="font-extrabold">Who sees your photos?</span> Only you, the BrightClean team and the cleaner
        who takes your job. Cleaners see the rooms and photos before they accept, so nobody is surprised on arrival.
      </Notice>

      {seededFrom && (
        <Notice tone="brand">
          <span className="flex items-start gap-1.5">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            We started this list from your {seededFrom.bedrooms} bedroom{seededFrom.bedrooms === 1 ? "" : "s"} and{" "}
            {seededFrom.bathrooms} bathroom{seededFrom.bathrooms === 1 ? "" : "s"}.
          </span>
        </Notice>
      )}

      {IS_DEMO && rooms.some(room => !room.customer_photo_url) && (
        <button type="button" className="min-h-11 rounded-full bg-brand-soft px-4 text-sm font-bold text-brand-dark"
          onClick={() => onRooms(current => current.map(room => room.customer_photo_url ? room : {
            ...room, customer_photo_url: demoRoomImage(room.room_type, "dirty"),
          }))}>
          Use sample photos for missing rooms
        </button>
      )}

      {prefilledFromBaseline && (
        <Notice tone="brand">
          <span className="flex items-start gap-1.5">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            Rooms prefilled from your Baseline Deep Clean. A fresh photo of any changed room helps the cleaner see
            today&apos;s state. Remove any you want skipped.
          </span>
        </Notice>
      )}

      <div>
        <FieldLabel hint={`${rooms.length}/${MAX_ROOMS}`}>Quick add</FieldLabel>
        <div className="flex flex-wrap gap-2">
          {QUICK_ROOMS.map((q) => (
            <button
              key={q.name}
              type="button"
              disabled={full}
              onClick={() => add(q.name, q.type)}
              className="flex h-10 items-center gap-1 rounded-full border border-line bg-card px-3.5 text-sm font-semibold text-ink-2 hover:border-brand hover:text-brand active:scale-95 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" /> {q.name}
            </button>
          ))}
          {custom === null ? (
            <button
              type="button"
              disabled={full}
              onClick={() => setCustom("")}
              className="flex h-10 items-center gap-1 rounded-full border border-dashed border-ink-3 bg-card px-3.5 text-sm font-semibold text-ink-2 active:scale-95 disabled:opacity-40"
            >
              <Plus className="h-3.5 w-3.5" /> Custom
            </button>
          ) : (
            <form
              className="flex w-full items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                add(custom, guessRoomType(custom));
                setCustom(null);
              }}
            >
              <input
                autoFocus
                value={custom}
                onChange={(e) => setCustom(e.target.value)}
                aria-label="Custom room name"
                placeholder="e.g. Sunroom, Kids' playroom"
                maxLength={40}
                className="h-11 flex-1 rounded-full border border-line bg-card px-4 text-sm outline-none focus:border-brand"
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
        <div className="flex flex-col items-center gap-2 rounded-2xl border-2 border-dashed border-line bg-card px-6 py-10 text-center">
          <Camera className="h-8 w-8 text-ink-3" />
          <p className="font-semibold">No rooms yet</p>
          <p className="text-sm text-ink-3">Tap a room above to add it.</p>
        </div>
      ) : (
        <div className="space-y-3">
          {rooms.map((room, i) => {
            const cps = ROOM_CHECKPOINTS[room.room_type];
            const shots = cps.filter((c) => room.details[c]).length;
            return (
              <Card key={room.key} className="space-y-3 p-3.5">
                <div className="flex items-center gap-2">
                  <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-ink text-xs font-bold text-on-ink">
                    {i + 1}
                  </span>
                  <input
                    value={room.room_name}
                    onChange={(e) => update(room.key, { room_name: e.target.value })}
                    aria-label="Room name"
                    maxLength={40}
                    className="min-w-0 flex-1 rounded-lg bg-transparent px-1 py-1 text-base font-extrabold outline-none focus:bg-surface-2"
                  />
                  <select
                    value={room.room_type}
                    onChange={(e) => update(room.key, { room_type: e.target.value as RoomType })}
                    aria-label="Room type"
                    className="h-8 rounded-lg bg-surface-2 px-2 text-xs font-bold text-ink-2 outline-none"
                  >
                    {TYPES.map((t) => (
                      <option key={t} value={t}>
                        {ROOM_TYPE_LABEL[t]}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => remove(room.key)}
                    className="flex h-10 w-10 items-center justify-center rounded-full text-ink-3 hover:bg-red-50 hover:text-danger"
                    aria-label={`Remove ${room.room_name}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </button>
                </div>

                <div className="relative">
                  <PhotoCapture
                    value={room.customer_photo_url}
                    folder="scope"
                    label={`Overview of ${room.room_name || "this room"}`}
                    onUploaded={(url) => update(room.key, { customer_photo_url: url })}
                  />
                  {room.customer_photo_url && <StageBadge stage="customer" className="pointer-events-none absolute left-2 top-2" />}
                </div>
                {!room.customer_photo_url && (
                  <p className="-mt-1.5 text-xs text-ink-3">Photo optional</p>
                )}

                <div>
                  <p className="mb-1.5 flex items-center justify-between text-xs font-bold text-ink-2">
                    <span>Detail shots · optional</span>
                    <span className="text-ink-3">
                      {shots}/{cps.length}
                    </span>
                  </p>
                  {/* pt-2/-mt-1: headroom so the corner × badges (-top-1.5) aren't clipped by the scroll strip */}
                  <div className="-mx-3.5 -mt-1 flex gap-2 overflow-x-auto px-3.5 pb-1 pt-2 [scrollbar-width:none]">
                    {cps.map((cp) => (
                      <DetailShotTile
                        key={cp}
                        label={cp}
                        value={room.details[cp] ?? null}
                        onChange={(url) => setDetail(room.key, cp, url)}
                      />
                    ))}
                  </div>
                </div>

                <textarea
                  value={room.customer_note}
                  onChange={(e) => update(room.key, { customer_note: e.target.value })}
                  aria-label={`Notes for ${room.room_name || "room"}`}
                  placeholder="Focus areas or notes (e.g. grease on stovetop, skip the desk)"
                  rows={2}
                  maxLength={300}
                  className="w-full resize-none rounded-xl border border-line bg-card px-3 py-2 text-sm outline-none focus:border-brand"
                />
              </Card>
            );
          })}
        </div>
      )}

      <div>
        <FieldLabel>Home layout notes</FieldLabel>
        <textarea
          value={layoutNotes}
          onChange={(e) => onLayoutNotes(e.target.value)}
          placeholder="Parking, stairs, rooms to skip, where supplies are kept…"
          aria-label="Home layout notes"
          rows={3}
          maxLength={500}
          className="w-full resize-none rounded-2xl border border-line bg-card px-3 py-2.5 text-sm outline-none focus:border-brand"
        />
        <p className="mt-1 text-xs text-ink-3">
          Crews see these before they accept. Keep door and lockbox codes in Entry instructions on the first step.
        </p>
      </div>
    </div>
  );
}

/** Small optional "+ shot" tile for one checkpoint. Tap to add, tap the × to clear. */
function DetailShotTile({
  label,
  value,
  onChange,
}: {
  label: string;
  value: string | null;
  onChange: (url: string | null) => void;
}) {
  const { session } = useAuth();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const onPick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file || !session) return;
    setBusy(true);
    setError(null);
    try {
      onChange(await uploadPhoto(file, session.user.id, "scope"));
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="w-[88px] shrink-0">
      <div className="relative">
        <button
          type="button"
          disabled={busy}
          onClick={() => input.current?.click()}
          title={error ?? label}
          className={clsx(
            "relative flex h-[66px] w-full items-center justify-center overflow-hidden rounded-xl border-2 border-dashed transition",
            value ? "border-transparent" : error ? "border-danger bg-red-50" : "border-line bg-surface hover:border-brand",
          )}
        >
          {value ? (
            <PhotoImg src={value} alt={label} className="h-full w-full object-cover" />
          ) : busy ? (
            <Loader2 className="h-5 w-5 animate-spin text-brand" />
          ) : (
            <span className="flex items-center gap-0.5 text-xs font-bold text-ink-3">
              <Plus className="h-3.5 w-3.5" /> shot
            </span>
          )}
        </button>
        {value && !busy && (
          <button
            type="button"
            onClick={() => onChange(null)}
            aria-label={`Remove ${label} shot`}
            className="absolute -right-1.5 -top-1.5 flex h-6 w-6 items-center justify-center rounded-full bg-ink text-on-ink shadow before:absolute before:-inset-2 before:content-['']"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <p className={clsx("mt-1 line-clamp-2 text-[10px] font-semibold leading-tight", error ? "text-danger" : "text-ink-3")}>
        {error ? "Upload failed, tap to retry" : label}
      </p>
      <input ref={input} type="file" accept="image/*" className="hidden" onChange={onPick} />
    </div>
  );
}
