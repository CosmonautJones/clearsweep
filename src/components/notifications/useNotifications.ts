"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { useDebouncedCallback, useRealtime } from "@/lib/realtime";
import { isMissingSchema } from "@/lib/notify/inbox";
import type { AppNotification } from "@/lib/types";
import { getAvailability, setAvailability, useNotificationsAvailability } from "./store";

export const PAGE_SIZE = 30;
const COLUMNS = "id,job_id,kind,title,body,created_at,read_at";

/**
 * The signed-in user's notifications, newest first, with a live unread count.
 * Realtime inserts/updates refetch (debounced); so does returning to the tab, because phones drop
 * the socket in the background. Nothing is requested once the table is known to be missing.
 */
export function useNotifications(uid: string | undefined) {
  const availability = useNotificationsAvailability();
  const [items, setItems] = useState<AppNotification[]>([]);
  const [unread, setUnread] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const limit = useRef(PAGE_SIZE);
  const version = useRef(0);

  const load = useCallback(async () => {
    if (!uid || getAvailability() === "no") return;
    const mine = ++version.current;
    try {
      const sb = supabase();
      const [list, count] = await Promise.all([
        sb.from("notifications").select(COLUMNS).eq("user_id", uid).order("created_at", { ascending: false }).limit(limit.current + 1),
        sb.from("notifications").select("id", { count: "exact", head: true }).eq("user_id", uid).is("read_at", null),
      ]);
      const failure = list.error ?? count.error;
      if (failure) {
        if (isMissingSchema(failure)) setAvailability("no");
        else if (version.current === mine) setError("We couldn't load your notifications. Pull down or try again in a moment.");
        return;
      }
      setAvailability("yes");
      if (version.current !== mine) return;
      const rows = (list.data ?? []) as AppNotification[];
      setItems(rows.slice(0, limit.current));
      setHasMore(rows.length > limit.current);
      setUnread(count.count ?? rows.filter((r) => !r.read_at).length);
      setError(null);
    } catch {
      if (version.current === mine) setError("We couldn't load your notifications. Check your connection and try again.");
    }
  }, [uid]);

  // New account (or sign-out): start clean, then fetch.
  useEffect(() => {
    version.current++;
    limit.current = PAGE_SIZE;
    setItems([]);
    setUnread(0);
    setHasMore(false);
    setError(null);
    void load();
  }, [load]);

  const reload = useDebouncedCallback(() => void load(), 250);
  const live = availability === "yes" && !!uid;
  useRealtime(live ? [{ table: "notifications", filter: `user_id=eq.${uid}` }] : [], reload, [uid, live]);

  useEffect(() => {
    if (!live) return;
    const onVisible = () => {
      if (document.visibilityState === "visible") reload();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [live, reload]);

  const showMore = useCallback(async () => {
    limit.current += PAGE_SIZE;
    setLoadingMore(true);
    try {
      await load();
    } finally {
      setLoadingMore(false);
    }
  }, [load]);

  /** Optimistic; a failed write is put right by the refetch. `ids` null = everything. */
  const markRead = useCallback(
    async (ids: string[] | null) => {
      const now = new Date().toISOString();
      version.current++; // an in-flight fetch must not undo the optimistic change
      setItems((prev) => prev.map((n) => (n.read_at || (ids && !ids.includes(n.id)) ? n : { ...n, read_at: now })));
      setUnread((u) => (ids ? Math.max(0, u - ids.length) : 0));
      try {
        const { error: e } = await supabase().rpc("mark_notifications_read", { p_ids: ids });
        if (e) throw e;
        setError(null);
      } catch (e) {
        if (isMissingSchema(e)) setAvailability("no");
        else setError("We couldn't mark that as read. Please try again.");
      }
      await load();
    },
    [load],
  );

  return { availability, items, unread, hasMore, loadingMore, error, showMore, markRead, reload: load };
}
