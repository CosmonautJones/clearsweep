"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { errMsg } from "@/lib/format";
import { isNotSetUp } from "@/lib/ops";
import { appendPage, EMPTY_GROUP, readPage, refreshFirst, type Group } from "@/lib/pagedGroup";

export interface PagedRpc<T> {
  /** "missing": this database has no such function yet — fall back to the old query. */
  state: "loading" | "ready" | "missing";
  rows: T[];
  hasMore: boolean;
  loadingMore: boolean;
  error: string | null;
  loadMore: () => void;
  /** Fresh first page over what is loaded (after a realtime change). */
  refresh: () => Promise<void>;
}

/**
 * One group of a 0.8.1 paged function (`crew_jobs_page`, `customer_jobs_page`): first page on mount,
 * "load more" with the function's own cursor, and a refresh that keeps the pages already loaded.
 * `key` restarts it (a different person or group).
 */
export function usePagedRpc<T extends { id: string; sort_at?: string | null }>(
  fn: string,
  args: Record<string, unknown>,
  map: (row: Record<string, unknown>) => T,
  { key, limit = 30, enabled = true }: { key: string; limit?: number; enabled?: boolean },
): PagedRpc<T> {
  const [group, setGroup] = useState<Group<T>>(EMPTY_GROUP);
  const [state, setState] = useState<PagedRpc<T>["state"]>("loading");
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const live = useRef({ fn, args, map, limit, group, state, loadingMore });
  live.current = { fn, args, map, limit, group, state, loadingMore };
  const run = useRef(0);

  const page = useCallback(async (cursor: Group<T>["cursor"]) => {
    const c = live.current;
    const { data, error: e } = await supabase().rpc(c.fn, { ...c.args, p_before: cursor?.before ?? null, p_before_id: cursor?.beforeId ?? null, p_limit: c.limit });
    if (e) throw e;
    return readPage<T>(data, c.map);
  }, []);

  const refresh = useCallback(async () => {
    if (live.current.state === "missing") return;
    const mine = ++run.current;
    try {
      const fresh = await page(null);
      if (run.current !== mine) return;
      setGroup((g) => refreshFirst(g, fresh));
      setState("ready");
      setError(null);
    } catch (e) {
      if (run.current !== mine) return;
      if (isNotSetUp(e)) setState("missing");
      else {
        // Keep the last good list on a passing error.
        setError(errMsg(e));
        setState((s) => (s === "loading" ? "ready" : s));
      }
    }
  }, [page]);

  useEffect(() => {
    if (!enabled) return;
    run.current++;
    setGroup(EMPTY_GROUP);
    setState("loading");
    setError(null);
    setLoadingMore(false);
    void refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, enabled]);

  const loadMore = useCallback(() => {
    const { group: g, loadingMore: busy, state: s } = live.current;
    if (busy || s !== "ready" || !g.hasMore) return;
    setLoadingMore(true);
    page(g.cursor).then(
      (next) => {
        // A refresh that replaced the list meanwhile wins (its cursor differs): this page would land in the wrong place.
        setGroup((now) => (now.cursor === g.cursor ? appendPage(now, next) : now));
        setLoadingMore(false);
      },
      (e) => {
        setError(errMsg(e));
        setLoadingMore(false);
      },
    );
  }, [page]);

  return { state, rows: group.rows, hasMore: group.hasMore, loadingMore, error, loadMore, refresh };
}
