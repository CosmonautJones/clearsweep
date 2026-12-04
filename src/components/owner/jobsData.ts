"use client";

// The owner's Jobs list, 30 at a time (0.8.1). On a database with `owner_jobs_page` /
// `owner_jobs_counts` the filtering, counting and paging happen there; on an older database the app
// reads every job once (what it always did) and does the same work itself, so the screen behaves the
// same either way and never renders more than the pages that were asked for.
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { useDebouncedCallback, useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import { isNotSetUp } from "@/lib/ops";
import { normalizeJob } from "@/components/owner/data";
import {
  PAGE_SIZE,
  cleanSearch,
  filterLocally,
  filterQuery,
  initialPaged,
  pagedReducer,
  rangeBounds,
  summarizeLocally,
  summaryFromCounts,
  type JobsFilter,
  type JobsSummary,
  type PageOf,
  type PagedAction,
  type PagedState,
} from "@/lib/jobsList";
import { num, type Job, type Profile } from "@/lib/types";

/** A job row as the list shows it: the job plus the two names (the paged function sends no `quote`). */
export type OwnerJobRow = Job & { customer_name: string | null; crew_name: string | null };

interface First {
  page: PageOf<OwnerJobRow>;
  summary: JobsSummary;
}

/** The most rows fetched in one go when coming back to a long, already scrolled list. */
export const RESTORE_MAX = 300;
/** `owner_jobs_page` clamps `p_limit` to this. */
const SERVER_MAX = 100;

// Whether this database has the paged functions. Asked once per page load.
let paged: "unknown" | "yes" | "no" = "unknown";

// ---------- Paged functions ----------
interface ServerCursor {
  before: string;
  beforeId: string;
}

const baseArgs = (f: JobsFilter) => {
  const b = rangeBounds(f);
  return { p_search: cleanSearch(f.q) || null, p_from: b.fromDay, p_to: b.toDay };
};

const fromServer = (r: Record<string, unknown>): OwnerJobRow => {
  const j = normalizeJob({ quote: null, ...r } as unknown as Job);
  return { ...j, customer_name: (r.customer_name as string | null) ?? null, crew_name: (r.crew_name as string | null) ?? null };
};

async function serverPage(f: JobsFilter, cursor: ServerCursor | null, limit: number): Promise<PageOf<OwnerJobRow>> {
  const { data, error } = await supabase().rpc("owner_jobs_page", {
    ...baseArgs(f),
    p_status: f.tab,
    p_before: cursor?.before ?? null,
    p_before_id: cursor?.beforeId ?? null,
    p_limit: Math.min(Math.max(1, limit), SERVER_MAX),
  });
  if (error) throw error;
  const d = (data ?? {}) as { rows?: unknown; has_more?: unknown; next_before?: unknown; next_before_id?: unknown };
  const rows = (Array.isArray(d.rows) ? (d.rows as Record<string, unknown>[]) : []).map(fromServer);
  const more = d.has_more === true && typeof d.next_before === "string" && typeof d.next_before_id === "string";
  return { rows, hasMore: more, cursor: more ? ({ before: d.next_before, beforeId: d.next_before_id } as ServerCursor) : null };
}

async function serverFirst(f: JobsFilter, want: number): Promise<First> {
  const sb = supabase();
  const [counts, first] = await Promise.all([sb.rpc("owner_jobs_counts", baseArgs(f)), serverPage(f, null, want)]);
  if (counts.error) throw counts.error;
  // Coming back to a long list: keep fetching until as many rows are loaded as were on screen.
  let page = first;
  while (page.hasMore && page.rows.length < want) {
    const next = await serverPage(f, page.cursor as ServerCursor, want - page.rows.length);
    page = { rows: [...page.rows, ...next.rows], hasMore: next.hasMore, cursor: next.cursor };
  }
  return { page, summary: summaryFromCounts(counts.data) };
}

// ---------- Older database: every job, read once, filtered here ----------
let everything: OwnerJobRow[] | null = null;
let reading: Promise<OwnerJobRow[]> | null = null;

async function readEverything(): Promise<OwnerJobRow[]> {
  const sb = supabase();
  const { data, error } = await sb.from("jobs").select("*").order("scheduled_window", { ascending: false });
  if (error) throw error;
  const rows = ((data as Job[]) ?? []).map(normalizeJob);
  const ids = [...new Set(rows.flatMap((j) => [j.customer_id, j.crew_id]).filter(Boolean) as string[])];
  const names: Record<string, string> = {};
  // In batches: several hundred ids don't fit in one request URL.
  for (let i = 0; i < ids.length; i += 150) {
    const { data: ps } = await sb.from("profiles").select("id, full_name").in("id", ids.slice(i, i + 150));
    for (const p of (ps as Pick<Profile, "id" | "full_name">[]) ?? []) names[p.id] = p.full_name;
  }
  return rows.map((j) => ({ ...j, customer_name: names[j.customer_id] ?? null, crew_name: j.crew_id ? (names[j.crew_id] ?? null) : null }));
}

async function localAll(fresh: boolean): Promise<OwnerJobRow[]> {
  if (everything && !fresh) return everything;
  reading ??= readEverything().finally(() => {
    reading = null;
  });
  everything = await reading;
  return everything;
}

const localPage = (all: OwnerJobRow[], f: JobsFilter, offset: number, limit: number): PageOf<OwnerJobRow> => {
  const shown = filterLocally(all, f);
  const end = offset + limit;
  return { rows: shown.slice(offset, end), hasMore: end < shown.length, cursor: end < shown.length ? { offset: end } : null };
};

// ---------- One interface over both ----------
async function fetchFirst(f: JobsFilter, want: number, fresh: boolean): Promise<First> {
  if (paged !== "no") {
    try {
      const out = await serverFirst(f, want);
      paged = "yes";
      return out;
    } catch (e) {
      if (!isNotSetUp(e)) throw e;
      paged = "no";
    }
  }
  const all = await localAll(fresh);
  return { page: localPage(all, f, 0, want), summary: summarizeLocally(all, f) };
}

async function fetchNext(f: JobsFilter, cursor: unknown): Promise<PageOf<OwnerJobRow>> {
  if (paged === "yes") return serverPage(f, cursor as ServerCursor, PAGE_SIZE);
  return localPage(await localAll(false), f, (cursor as { offset: number }).offset, PAGE_SIZE);
}

/** Only for tests and the visual harness: forget what was learned about the database. */
export function resetOwnerJobsCache() {
  paged = "unknown";
  everything = null;
}

// ---------- Hook ----------
type Row = OwnerJobRow;
const reducer = (s: PagedState<Row>, a: PagedAction<Row>) => pagedReducer<Row>(s, a);

/** Columns worth updating in place when one job changes (the rest of the row is unaffected by them). */
const LIVE_TEXT = ["status", "scheduled_window", "scheduled_end", "cancel_reason", "crew_id", "address"] as const;
const LIVE_NUM = ["estimated_price", "crew_payout", "deposit_amount", "travel_fee", "travel_fee_cleaner"] as const;

/**
 * The rows for a filter, with "load more", live updates and the per-tab counts.
 * `initialCount`: asked once, when the first load starts, for how many rows to load straight away
 * (more than a page when restoring a scrolled list).
 */
export function useOwnerJobs(filter: JobsFilter, initialCount?: () => number | undefined) {
  const key = filterQuery(filter);
  const [state, dispatch] = useReducer(reducer, key, (k) => initialPaged<Row>(k));
  const latest = useRef({ filter, key, state });
  latest.current = { filter, key, state };
  const askCount = useRef(initialCount);
  askCount.current = initialCount;
  const refreshNo = useRef(0);
  const firstLoad = useRef(true);

  // A new filter: start over.
  useEffect(() => {
    let alive = true;
    dispatch({ type: "filter", key });
    // Coming (back) to the screen always reads the database; changing a filter can reuse what was read.
    const fresh = firstLoad.current;
    firstLoad.current = false;
    // Only the first load restores a longer list.
    const n = fresh ? Math.min(Math.max(PAGE_SIZE, askCount.current?.() ?? PAGE_SIZE), RESTORE_MAX) : PAGE_SIZE;
    fetchFirst(latest.current.filter, n, fresh).then(
      (first) => alive && dispatch({ type: "first", key, ...first }),
      (e) => alive && dispatch({ type: "failed", key, message: errMsg(e) }),
    );
    return () => {
      alive = false;
    };
  }, [key]);

  const loadMore = useCallback(() => {
    const { filter: f, key: k, state: s } = latest.current;
    if (s.key !== k || s.phase !== "ready" || !s.hasMore) return;
    const after = s.cursor;
    dispatch({ type: "more", key: k });
    fetchNext(f, after).then(
      (page) => dispatch({ type: "next", key: k, after, page }),
      (e) => dispatch({ type: "failed", key: k, message: errMsg(e) }),
    );
  }, []);

  /** Fresh first page and counts over what is on screen. Rows further down are left alone. */
  const refresh = useCallback(async () => {
    const { filter: f, key: k, state: s } = latest.current;
    if (s.key !== k || s.phase === "loading") return; // the first load is already on its way
    const mine = ++refreshNo.current;
    try {
      const first = await fetchFirst(f, PAGE_SIZE, true);
      if (refreshNo.current === mine) dispatch({ type: "first", key: k, refresh: true, ...first });
    } catch (e) {
      if (refreshNo.current === mine) dispatch({ type: "failed", key: k, message: errMsg(e) });
    }
  }, []);

  // Realtime: bursts (Fast-Verify, a recurring-visits run) collapse into one refetch of page one.
  const soon = useDebouncedCallback(() => void refresh(), 600);
  useRealtime(
    [{ table: "jobs" }],
    (p) => {
      const id = String((p.new?.id ?? p.old?.id) || "");
      const loaded = id ? latest.current.state.rows.find((r) => r.id === id) : undefined;
      if (loaded && p.eventType === "DELETE") dispatch({ type: "patch", id, row: null });
      else if (loaded && p.eventType === "UPDATE") {
        // Show the change at once wherever the row is, even far below the first page.
        const row: Record<string, unknown> = {};
        for (const c of LIVE_TEXT) if (c in p.new) row[c] = p.new[c];
        for (const c of LIVE_NUM) if (p.new[c] != null) row[c] = num(p.new[c]);
        if ("crew_id" in p.new && p.new.crew_id !== loaded.crew_id) {
          row.crew_name = null;
          const crewId = p.new.crew_id as string | null;
          if (crewId)
            void supabase()
              .from("profiles")
              .select("full_name")
              .eq("id", crewId)
              .maybeSingle()
              .then(({ data }) => data && dispatch({ type: "patch", id, row: { crew_name: (data as { full_name: string }).full_name } }));
        }
        dispatch({ type: "patch", id, row: row as Partial<Row> });
      }
      soon();
    },
    [],
  );
  // Phones drop the socket in the background: catch up when the tab is looked at again.
  useEffect(() => {
    const onVisible = () => document.visibilityState === "visible" && soon();
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [soon]);

  // Until the effect above has run for a new filter, show that filter as loading (never the old rows).
  const view: PagedState<Row> = state.key === key ? state : { ...initialPaged<Row>(key), summary: state.summary };
  return { ...view, loadMore, refresh };
}

/**
 * One job in full for the detail sheet (the list rows carry no `quote`, and a notification can link to
 * a job that isn't in the loaded pages). `fallback` is shown while the full row is on its way.
 */
export function useOwnerJob(id: string | null, fallback?: OwnerJobRow) {
  const [full, setFull] = useState<{ id: string; row: OwnerJobRow | null } | null>(null);
  const load = useCallback(async () => {
    if (!id) return;
    const sb = supabase();
    const { data, error } = await sb.from("jobs").select("*").eq("id", id).maybeSingle();
    if (error) return; // keep what is shown; realtime or the next change tries again
    if (!data) return setFull({ id, row: null });
    const job = normalizeJob(data as Job);
    const ids = [job.customer_id, job.crew_id].filter(Boolean) as string[];
    const { data: ps } = await sb.from("profiles").select("id, full_name").in("id", ids);
    const names = Object.fromEntries(((ps as Pick<Profile, "id" | "full_name">[]) ?? []).map((p) => [p.id, p.full_name]));
    setFull({ id, row: { ...job, customer_name: names[job.customer_id] ?? null, crew_name: job.crew_id ? (names[job.crew_id] ?? null) : null } });
  }, [id]);
  useEffect(() => {
    void load();
  }, [load]);
  const soon = useDebouncedCallback(() => void load(), 250);
  useRealtime(id ? [{ table: "jobs", filter: `id=eq.${id}` }] : [], soon, [id]);

  const mine = full && full.id === id ? full : null;
  return {
    job: id ? (mine ? mine.row : (fallback ?? null)) : null,
    /** The database says there is no such job (deleted, or not this owner's). */
    missing: !!id && !!mine && mine.row === null,
    reload: load,
  };
}
