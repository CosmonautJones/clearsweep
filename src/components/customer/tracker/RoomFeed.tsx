"use client";

import { useState } from "react";
import clsx from "clsx";
import { CircleCheck, Sparkles } from "lucide-react";
import { Card, Photo } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import type { JobRoom } from "@/lib/types";

export const roomKey = (name: string) => name.trim().toLowerCase();

/**
 * Room-by-room transparency feed: the customer's scope photo next to the crew's live Before/After.
 * In `compare` mode, today's After sits beside the Baseline Deep Clean's After for the same room.
 */
export function RoomFeed({
  rooms,
  flash,
  compare,
  baseline,
}: {
  rooms: JobRoom[];
  flash: Set<string>;
  compare: boolean;
  baseline: Map<string, JobRoom> | null;
}) {
  const [viewer, setViewer] = useState<{ src: string; title: string } | null>(null);
  const open = (src: string | null | undefined, title: string) => src && setViewer({ src, title });

  return (
    <>
      <div className="space-y-3">
        {rooms.map((room) => {
          const isNew = flash.has(room.id);
          const base = baseline?.get(roomKey(room.room_name));
          const state = room.is_completed
            ? "done"
            : room.crew_before_photo_url || room.crew_after_photo_url
              ? "cleaning"
              : "waiting";
          return (
            <Card
              key={room.id}
              className={clsx(
                "p-3.5 transition-all duration-500",
                isNew && "ring-2 ring-brand shadow-lg shadow-brand/20",
              )}
            >
              <div className="mb-2.5 flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  {room.is_completed ? (
                    <CircleCheck className="h-5 w-5 shrink-0 text-brand" />
                  ) : (
                    <span
                      className={clsx(
                        "h-2.5 w-2.5 shrink-0 rounded-full",
                        state === "cleaning" ? "animate-pulse bg-brand" : "bg-line",
                      )}
                    />
                  )}
                  <p className="truncate font-bold">{room.room_name}</p>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  {isNew && (
                    <span className="inline-flex animate-pulse items-center gap-1 rounded-full bg-brand px-2 py-0.5 text-[11px] font-bold text-white">
                      <Sparkles className="h-3 w-3" /> New
                    </span>
                  )}
                  <span
                    className={clsx(
                      "rounded-full px-2 py-0.5 text-[11px] font-bold",
                      state === "done" && "bg-brand-soft text-brand-dark",
                      state === "cleaning" && "bg-sky-100 text-sky-800",
                      state === "waiting" && "bg-surface-2 text-ink-3",
                    )}
                  >
                    {state === "done" ? "Done" : state === "cleaning" ? "Cleaning" : "Waiting"}
                  </span>
                </div>
              </div>

              {compare ? (
                <div className="grid grid-cols-2 gap-2">
                  <Photo
                    src={room.crew_after_photo_url}
                    alt={`${room.room_name} today`}
                    label="Today"
                    onClick={room.crew_after_photo_url ? () => open(room.crew_after_photo_url, `${room.room_name} · Today`) : undefined}
                  />
                  {base ? (
                    <Photo
                      src={base.crew_after_photo_url}
                      alt={`${room.room_name} baseline`}
                      label="Baseline"
                      onClick={
                        base.crew_after_photo_url ? () => open(base.crew_after_photo_url, `${room.room_name} · Baseline`) : undefined
                      }
                    />
                  ) : (
                    <div className="flex aspect-[4/3] items-center justify-center rounded-xl bg-surface-2 px-2 text-center text-xs text-ink-3">
                      No baseline photo for this room
                    </div>
                  )}
                </div>
              ) : (
                <div className="grid grid-cols-3 gap-2">
                  <Photo
                    src={room.customer_photo_url}
                    alt={`${room.room_name} — your photo`}
                    label="You"
                    onClick={room.customer_photo_url ? () => open(room.customer_photo_url, `${room.room_name} · Your photo`) : undefined}
                  />
                  <Photo
                    key={room.crew_before_photo_url ?? "nb"}
                    src={room.crew_before_photo_url}
                    alt={`${room.room_name} before`}
                    label="Before"
                    className={clsx(room.crew_before_photo_url && "animate-fade-in")}
                    onClick={
                      room.crew_before_photo_url ? () => open(room.crew_before_photo_url, `${room.room_name} · Before`) : undefined
                    }
                  />
                  <Photo
                    key={room.crew_after_photo_url ?? "na"}
                    src={room.crew_after_photo_url}
                    alt={`${room.room_name} after`}
                    label="After"
                    className={clsx(room.crew_after_photo_url && "animate-fade-in")}
                    onClick={room.crew_after_photo_url ? () => open(room.crew_after_photo_url, `${room.room_name} · After`) : undefined}
                  />
                </div>
              )}

              {room.customer_note && (
                <p className="mt-2.5 rounded-xl bg-surface-2 px-3 py-2 text-sm text-ink-2">
                  <span className="font-semibold text-ink">Your note: </span>
                  {room.customer_note}
                </p>
              )}
            </Card>
          );
        })}
      </div>

      <Sheet open={!!viewer} onClose={() => setViewer(null)} title={viewer?.title}>
        {viewer && (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={viewer.src} alt={viewer.title} className="max-h-[75dvh] w-full rounded-2xl bg-surface-2 object-contain" />
        )}
      </Sheet>
    </>
  );
}
