"use client";

import { useCallback, useEffect, useRef } from "react";
import { supabase } from "./supabase";

export type Table =
  | "jobs"
  | "job_rooms"
  | "job_photos"
  | "scope_adjustments"
  | "messages"
  | "profiles"
  | "payments"
  | "rate_card"
  | "hubs"
  | "notifications";

/**
 * Subscribe to Postgres changes on one or more tables and call `onChange` for each event.
 * Typical use: refetch on change. `filter` uses Supabase syntax, e.g. `job_id=eq.<uuid>`.
 *
 *   useRealtime([{ table: "job_rooms", filter: `job_id=eq.${id}` }], () => reload(), [id]);
 */
export function useRealtime(
  subs: { table: Table; filter?: string }[],
  onChange: (payload: { table: string; eventType: string; new: Record<string, unknown>; old: Record<string, unknown> }) => void,
  deps: unknown[],
) {
  const cb = useRef(onChange);
  cb.current = onChange;

  useEffect(() => {
    if (
      !subs.length ||
      subs.some((s) => s.filter?.includes("undefined") || s.filter?.includes("eq.null") || s.filter?.endsWith("eq."))
    ) {
      return;
    }
    const sb = supabase();
    const name = `rt-${subs.map((s) => `${s.table}:${s.filter ?? "*"}`).join("|")}-${Math.random().toString(36).slice(2, 7)}`;
    let channel = sb.channel(name);
    for (const s of subs) {
      channel = channel.on(
        "postgres_changes" as never,
        { event: "*", schema: "public", table: s.table, ...(s.filter ? { filter: s.filter } : {}) } as never,
        ((payload: { table: string; eventType: string; new: Record<string, unknown>; old: Record<string, unknown> }) =>
          cb.current(payload)) as never,
      );
    }
    let connectedOnce = false;
    channel.subscribe((status) => {
      if (status === "SUBSCRIBED") {
        if (connectedOnce) cb.current({ table: subs[0].table, eventType: "RECONNECT", new: {}, old: {} });
        connectedOnce = true;
      }
    });
    const onWake = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      cb.current({ table: subs[0].table, eventType: "RECONNECT", new: {}, old: {} });
    };
    if (typeof window !== "undefined") {
      window.addEventListener("online", onWake);
      document.addEventListener("visibilitychange", onWake);
    }
    return () => {
      if (typeof window !== "undefined") {
        window.removeEventListener("online", onWake);
        document.removeEventListener("visibilitychange", onWake);
      }
      sb.removeChannel(channel);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

/**
 * Returns a stable function that runs `fn` once, `ms` after the last call.
 * Use for realtime refetches so bursts (e.g. Fast-Verify) collapse into one reload.
 */
export function useDebouncedCallback(fn: () => void, ms = 200) {
  const ref = useRef(fn);
  ref.current = fn;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);
  return useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => ref.current(), ms);
  }, [ms]);
}
