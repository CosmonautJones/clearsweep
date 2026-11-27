"use client";

import { useState } from "react";
import clsx from "clsx";
import { Check, CircleCheck, Sparkles, Wrench } from "lucide-react";
import { Card } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { CompareSlider, StageBadge, StagedPhoto, type PhotoStage } from "@/components/ui/Stage";
import type { JobPhoto, JobRoom } from "@/lib/types";
import { checkpointProgress, roomKey } from "../data";

export type Viewer = { src: string; title: string } | null;

const STAGE_ORDER: Record<JobPhoto["stage"], number> = { customer: 0, before: 1, after: 2 };

/** Full-screen-ish photo viewer sheet. */
export function PhotoViewer({ viewer, onClose }: { viewer: Viewer; onClose: () => void }) {
  return (
    <Sheet open={!!viewer} onClose={onClose} title={viewer?.title}>
      {viewer && (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={viewer.src} alt={viewer.title} className="max-h-[75dvh] w-full rounded-2xl bg-surface-2 object-contain" />
      )}
    </Sheet>
  );
}

/** Small horizontal strip of guided detail shots (job_photos), ordered Customer → Before → After. */
export function DetailStrip({
  photos,
  roomName,
  onOpen,
  stages,
}: {
  photos: JobPhoto[] | undefined;
  roomName: string;
  onOpen: (v: Viewer) => void;
  stages?: JobPhoto["stage"][];
}) {
  const list = (photos ?? [])
    .filter((p) => !stages || stages.includes(p.stage))
    .sort((a, b) => STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] || a.created_at.localeCompare(b.created_at));
  if (!list.length) return null;
  return (
    <div className="-mx-3.5 flex gap-2 overflow-x-auto px-3.5 pb-0.5 [scrollbar-width:none]">
      {list.map((p) => (
        <button
          key={p.id}
          type="button"
          onClick={() => onOpen({ src: p.url, title: `${roomName} · ${p.checkpoint ?? "Detail"} (${p.stage})` })}
          className="w-[76px] shrink-0 text-left"
        >
          <span className="relative block h-14 w-full overflow-hidden rounded-lg bg-surface-2">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={p.url} alt={p.checkpoint ?? "Detail"} className="h-full w-full object-cover" loading="lazy" />
            <StageBadge stage={p.stage as PhotoStage} className="absolute bottom-1 left-1 px-1 py-0 text-[8px]" />
          </span>
          <span className="mt-0.5 line-clamp-1 block text-[10px] font-semibold text-ink-3">{p.checkpoint ?? "Detail"}</span>
        </button>
      ))}
    </div>
  );
}

/**
 * Live room-by-room feed: the customer's scope photo next to the crew's Before / After, guided detail shots,
 * and checkpoint progress. With `compare`, a wipe slider of the baseline's After vs today's After.
 */
export function RoomFeed({
  rooms,
  photos,
  flash,
  compare,
  baseline,
}: {
  rooms: JobRoom[];
  photos: Map<string, JobPhoto[]>;
  flash: Set<string>;
  compare: boolean;
  baseline: Map<string, JobRoom> | null;
}) {
  const [viewer, setViewer] = useState<Viewer>(null);
  const open = (src: string | null | undefined, title: string) => src && setViewer({ src, title });

  return (
    <>
      <div className="space-y-3">
        {rooms.map((room) => {
          const isNew = flash.has(room.id);
          const base = baseline?.get(roomKey(room.room_name));
          const cp = checkpointProgress(room);
          const state = room.flagged
            ? "touchup"
            : room.is_completed
              ? "done"
              : room.crew_before_photo_url || room.crew_after_photo_url || cp.done > 0
                ? "cleaning"
                : "waiting";
          return (
            <Card
              key={room.id}
              className={clsx(
                "space-y-2.5 p-3.5 transition-all duration-500",
                isNew && "ring-2 ring-brand shadow-lg shadow-brand/20",
                room.flagged && !isNew && "ring-2 ring-orange-300",
              )}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  {state === "done" ? (
                    <CircleCheck className="h-5 w-5 shrink-0 text-emerald-600" />
                  ) : state === "touchup" ? (
                    <Wrench className="h-4 w-4 shrink-0 text-orange-600" />
                  ) : (
                    <span
                      className={clsx("h-2.5 w-2.5 shrink-0 rounded-full", state === "cleaning" ? "animate-pulse bg-brand" : "bg-line")}
                    />
                  )}
                  <p className="truncate font-extrabold">{room.room_name}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {isNew && (
                    <span className="inline-flex animate-pulse items-center gap-1 rounded-full bg-brand px-2 py-0.5 text-[11px] font-bold text-white">
                      <Sparkles className="h-3 w-3" /> New
                    </span>
                  )}
                  <span
                    className={clsx(
                      "rounded-full px-2 py-0.5 text-[11px] font-extrabold",
                      state === "done" && "bg-emerald-100 text-emerald-800",
                      state === "cleaning" && "bg-brand-soft text-brand-dark",
                      state === "touchup" && "bg-orange-100 text-orange-800",
                      state === "waiting" && "bg-surface-2 text-ink-3",
                    )}
                  >
                    {{ done: "Verified", cleaning: "Cleaning", touchup: "Touch-up", waiting: "Waiting" }[state]}
                  </span>
                </div>
              </div>

              {compare ? (
                base?.crew_after_photo_url && room.crew_after_photo_url ? (
                  <CompareSlider left={base.crew_after_photo_url} right={room.crew_after_photo_url} leftStage="baseline" rightStage="after" />
                ) : (
                  <div className="grid grid-cols-2 gap-2">
                    <StagedPhoto
                      src={base?.crew_after_photo_url}
                      stage="baseline"
                      alt={`${room.room_name} baseline`}
                      onClick={base?.crew_after_photo_url ? () => open(base.crew_after_photo_url, `${room.room_name} · Baseline`) : undefined}
                    />
                    <StagedPhoto
                      src={room.crew_after_photo_url}
                      stage="after"
                      alt={`${room.room_name} today`}
                      onClick={room.crew_after_photo_url ? () => open(room.crew_after_photo_url, `${room.room_name} · Today`) : undefined}
                    />
                    <p className="col-span-2 text-center text-[11px] text-ink-3">
                      {base ? "The slider appears once today's After photo is in." : "No baseline photo for this room."}
                    </p>
                  </div>
                )
              ) : (
                <div className="grid grid-cols-3 gap-2">
                  <StagedPhoto
                    src={room.customer_photo_url}
                    stage="customer"
                    alt={`${room.room_name}, your photo`}
                    onClick={room.customer_photo_url ? () => open(room.customer_photo_url, `${room.room_name} · Your photo`) : undefined}
                  />
                  <StagedPhoto
                    key={room.crew_before_photo_url ?? "nb"}
                    src={room.crew_before_photo_url}
                    stage="before"
                    alt={`${room.room_name} before`}
                    className={clsx(room.crew_before_photo_url && "animate-fade-in")}
                    onClick={room.crew_before_photo_url ? () => open(room.crew_before_photo_url, `${room.room_name} · Before`) : undefined}
                  />
                  <StagedPhoto
                    key={room.crew_after_photo_url ?? "na"}
                    src={room.crew_after_photo_url}
                    stage="after"
                    alt={`${room.room_name} after`}
                    className={clsx(room.crew_after_photo_url && "animate-fade-in")}
                    onClick={room.crew_after_photo_url ? () => open(room.crew_after_photo_url, `${room.room_name} · After`) : undefined}
                  />
                </div>
              )}

              <DetailStrip photos={photos.get(room.id)} roomName={room.room_name} onOpen={setViewer} />

              {cp.total > 0 && (
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11px] font-bold text-ink-2">
                    <span>
                      {cp.done}/{cp.total} checkpoints
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    {room.checkpoints.map((c) => (
                      <span
                        key={c.label}
                        className={clsx(
                          "inline-flex items-center gap-0.5 rounded-md px-1.5 py-0.5 text-[10px] font-bold",
                          c.done ? "bg-emerald-50 text-emerald-800" : "bg-surface-2 text-ink-3",
                        )}
                      >
                        {c.done && <Check className="h-3 w-3" />}
                        {c.label}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {room.flagged && (
                <p className="rounded-xl bg-orange-50 px-3 py-2 text-sm text-orange-900">
                  <span className="font-bold">Touch-up requested{room.flag_note ? ": " : ""}</span>
                  {room.flag_note}
                </p>
              )}
              {room.customer_note && (
                <p className="rounded-xl bg-surface-2 px-3 py-2 text-sm text-ink-2">
                  <span className="font-semibold text-ink">Your note: </span>
                  {room.customer_note}
                </p>
              )}
            </Card>
          );
        })}
      </div>

      <PhotoViewer viewer={viewer} onClose={() => setViewer(null)} />
    </>
  );
}
