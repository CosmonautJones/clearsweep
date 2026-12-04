"use client";

import { supabase } from "@/lib/supabase";
import type { Checkpoint, JobRoom, SubmitSummary } from "@/lib/types";
import { num } from "@/lib/types";
import { demoRoomImage } from "@/lib/demoPhotos";

async function rpc<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase().rpc(name, args);
  if (error) throw error;
  return data as T;
}

export const setOnline = (online: boolean) => rpc("set_online", { p_online: online });
export const acceptJob = (jobId: string) => rpc("accept_job", { p_job_id: jobId });
export const startJob = (jobId: string) => rpc("start_job", { p_job_id: jobId });
/** 0.8: tells the customer the cleaner is on the way, with an arrival estimate in minutes (or none). */
export const onTheWay = (jobId: string, etaMinutes: number | null) => rpc("crew_on_the_way", { p_job_id: jobId, p_eta_minutes: etaMinutes });

export function updateRoom(roomId: string, args: { p_before_url?: string; p_after_url?: string; p_completed?: boolean }) {
  return rpc("crew_update_room", { p_room_id: roomId, ...args });
}

/** Sends the FULL updated checkpoint array. */
export function updateCheckpoints(roomId: string, checkpoints: Checkpoint[]) {
  return rpc("crew_update_checkpoints", { p_room_id: roomId, p_checkpoints: checkpoints });
}

export function addJobPhoto(roomId: string, stage: "before" | "after", checkpoint: string | null, url: string) {
  return rpc<string>("add_job_photo", { p_room_id: roomId, p_stage: stage, p_checkpoint: checkpoint, p_url: url });
}

export async function submitJob(jobId: string): Promise<SubmitSummary> {
  const s = (await rpc<Partial<SubmitSummary>>("submit_job", { p_job_id: jobId })) ?? {};
  return {
    job_id: s.job_id ?? jobId,
    payout: num(s.payout),
    price: num(s.price),
    duration_mins: num(s.duration_mins),
    auto_approve_at: s.auto_approve_at ?? "",
    touch_up: !!s.touch_up,
  };
}

/** True when accept_job failed because another crew got there first. */
export const isTakenError = (e: unknown) =>
  /already taken|not open|no longer/i.test(String((e as { message?: string })?.message ?? e));

/**
 * DEMO SHORTCUT (Gemini "Fast-Verify"): for every unfinished room, fill Before (if empty) with the
 * room type's dirty illustration, tick every checkpoint, set After to the clean illustration and mark
 * the room complete — through the real RPCs, one after another, so the server rules still apply.
 * In touch_up, flagged rooms always get a fresh After (cache-busted URL so it counts as a new shot).
 */
export async function fastVerifyAll(
  rooms: JobRoom[],
  { touchUp, onProgress }: { touchUp: boolean; onProgress?: (done: number, total: number) => void },
) {
  const todo = rooms.filter(
    (r) =>
      !r.is_completed ||
      !r.crew_after_photo_url ||
      !r.crew_before_photo_url ||
      (touchUp && r.flagged) ||
      r.checkpoints.some((c) => !c.done),
  );
  let done = 0;
  onProgress?.(0, todo.length);
  for (const r of todo) {
    if (r.checkpoints.some((c) => !c.done)) {
      await updateCheckpoints(
        r.id,
        r.checkpoints.map((c) => ({ ...c, done: true })),
      );
    }
    const clean = demoRoomImage(r.room_type, "clean");
    await updateRoom(r.id, {
      ...(r.crew_before_photo_url ? {} : { p_before_url: demoRoomImage(r.room_type, "dirty") }),
      p_after_url: touchUp && r.flagged ? `${clean}?touchup=${Date.now()}` : clean,
      p_completed: true,
    });
    onProgress?.(++done, todo.length);
  }
  return todo.length;
}
