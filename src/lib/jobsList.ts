// Pure rules for the owner's paged Jobs screen (0.8.1): which filter is on, how it is written into
// the URL, what a date range means in the service time zone, and how pages of rows are merged.
// No React and no Supabase in here, so every rule is unit-tested in jobsList.test.ts.
import { TZDate } from "@date-fns/tz";
import { SERVICE_ZONE } from "./schedule";
import type { JobStatus } from "./types";

export const PAGE_SIZE = 30;

export const JOB_STATUSES: JobStatus[] = [
  "open",
  "accepted",
  "in_progress",
  "scope_adjustment_pending",
  "touch_up",
  "pending_review",
  "completed",
  "cancelled",
];
/** What the "Active" tab means: a cleaner has the job and it is not finished. */
export const ACTIVE_STATUSES: JobStatus[] = ["accepted", "in_progress", "scope_adjustment_pending", "pending_review", "touch_up"];

export type JobsTab = "all" | "active" | JobStatus;
export type RangeKey = "all" | "week" | "month" | "3months" | "custom";

export interface JobsFilter {
  tab: JobsTab;
  /** Search text as typed (trimmed when sent). */
  q: string;
  range: RangeKey;
  /** Custom range, `YYYY-MM-DD` service-zone days, either end may be empty. Only used when `range` is "custom". */
  from: string;
  to: string;
}

export const DEFAULT_FILTER: JobsFilter = { tab: "all", q: "", range: "all", from: "", to: "" };

export const RANGE_OPTIONS: { key: Exclude<RangeKey, "custom">; label: string }[] = [
  { key: "week", label: "This week" },
  { key: "month", label: "This month" },
  { key: "3months", label: "Last 3 months" },
  { key: "all", label: "All time" },
];

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (v: string | null | undefined): v is string => {
  if (!v || !DAY.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
};
const isTab = (v: string | null): v is JobsTab => v === "all" || v === "active" || JOB_STATUSES.includes(v as JobStatus);
const isRange = (v: string | null): v is RangeKey => v === "all" || v === "week" || v === "month" || v === "3months" || v === "custom";

/** Search text is capped so a pasted essay never reaches the database. */
export const SEARCH_MAX = 80;
export const cleanSearch = (q: string) => q.replace(/\s+/g, " ").trim().slice(0, SEARCH_MAX);

/** Read the filter out of the page's query string. Anything unknown falls back to the default. */
export function parseFilter(params: { get(name: string): string | null }): JobsFilter {
  const status = params.get("status");
  const range = params.get("range");
  const from = params.get("from");
  const to = params.get("to");
  const f: JobsFilter = {
    tab: isTab(status) ? status : "all",
    q: (params.get("q") ?? "").slice(0, SEARCH_MAX),
    range: isRange(range) ? range : "all",
    from: "",
    to: "",
  };
  if (f.range === "custom") {
    f.from = isDay(from) ? from : "";
    f.to = isDay(to) ? to : "";
    // A custom range with neither end is no range at all.
    if (!f.from && !f.to) f.range = "all";
    // Ends the wrong way round: swap rather than show nothing.
    else if (f.from && f.to && f.from > f.to) [f.from, f.to] = [f.to, f.from];
  }
  return f;
}

/**
 * The query string for a filter ("" for the default one), so the address stays clean and Back
 * restores exactly what was on screen. Parameters this screen doesn't own (`job`, `theme`…) are kept.
 */
export function filterQuery(f: JobsFilter, keep?: { forEach(fn: (value: string, key: string) => void): void }): string {
  const out = new URLSearchParams();
  keep?.forEach((value, key) => {
    if (!OWNED.includes(key)) out.append(key, value);
  });
  if (f.tab !== "all") out.set("status", f.tab);
  const q = cleanSearch(f.q);
  if (q) out.set("q", q);
  if (f.range !== "all") {
    if (f.range !== "custom") out.set("range", f.range);
    else if (f.from || f.to) {
      out.set("range", "custom");
      if (f.from) out.set("from", f.from);
      if (f.to) out.set("to", f.to);
    }
  }
  const s = out.toString();
  return s ? `?${s}` : "";
}
const OWNED = ["status", "q", "range", "from", "to"];

export const isDefaultFilter = (f: JobsFilter) => filterQuery(f) === "";
/** Same rows on screen? (Search is compared the way it is sent.) */
export const sameFilter = (a: JobsFilter, b: JobsFilter) => filterQuery(a) === filterQuery(b);

/** How many filters besides the status tab are on (for "Clear filters"). */
export function activeFilterCount(f: JobsFilter): number {
  return (f.tab !== "all" ? 1 : 0) + (cleanSearch(f.q) ? 1 : 0) + (f.range !== "all" && (f.range !== "custom" || !!f.from || !!f.to) ? 1 : 0);
}

// ---------- Date ranges (service time zone) ----------
const pad = (n: number) => String(n).padStart(2, "0");
const keyOf = (d: TZDate) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const startOfDay = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return new TZDate(y, m - 1, d, 0, 0, 0, SERVICE_ZONE);
};

export interface RangeBounds {
  /** Inclusive start (ISO timestamp), or null for "from the beginning". */
  from: string | null;
  /** Exclusive end (ISO timestamp), or null for "no end". */
  to: string | null;
  /** First and last day shown to people, `YYYY-MM-DD`. */
  fromDay: string | null;
  toDay: string | null;
}

/**
 * The scheduled-time window a range stands for, as midnight-to-midnight in America/Detroit:
 * this week = Monday to Sunday, this month = the calendar month, last 3 months = the same day three
 * months ago up to the end of today, custom = the chosen days inclusive.
 */
export function rangeBounds(f: Pick<JobsFilter, "range" | "from" | "to">, now = new Date()): RangeBounds {
  const today = new TZDate(now.getTime(), SERVICE_ZONE);
  const y = today.getFullYear(), m = today.getMonth(), d = today.getDate();
  const span = (a: TZDate | null, bExclusive: TZDate | null): RangeBounds => ({
    from: a ? new Date(a.getTime()).toISOString() : null,
    to: bExclusive ? new Date(bExclusive.getTime()).toISOString() : null,
    fromDay: a ? keyOf(a) : null,
    toDay: bExclusive ? keyOf(new TZDate(bExclusive.getFullYear(), bExclusive.getMonth(), bExclusive.getDate() - 1, SERVICE_ZONE)) : null,
  });
  switch (f.range) {
    case "week": {
      const monday = d - ((today.getDay() + 6) % 7);
      return span(new TZDate(y, m, monday, SERVICE_ZONE), new TZDate(y, m, monday + 7, SERVICE_ZONE));
    }
    case "month":
      return span(new TZDate(y, m, 1, SERVICE_ZONE), new TZDate(y, m + 1, 1, SERVICE_ZONE));
    case "3months": {
      // The same day three months back, clamped to that month's last day (31 May → 28/29 Feb).
      const lastOfTarget = new TZDate(y, m - 2, 0, SERVICE_ZONE).getDate();
      return span(new TZDate(y, m - 3, Math.min(d, lastOfTarget), SERVICE_ZONE), new TZDate(y, m, d + 1, SERVICE_ZONE));
    }
    case "custom": {
      const a = isDay(f.from) ? startOfDay(f.from) : null;
      const b = isDay(f.to) ? startOfDay(f.to) : null;
      const [lo, hi] = a && b && a.getTime() > b.getTime() ? [b, a] : [a, b];
      return span(lo, hi ? new TZDate(hi.getFullYear(), hi.getMonth(), hi.getDate() + 1, SERVICE_ZONE) : null);
    }
    default:
      return span(null, null);
  }
}

const SHORT = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });
const shortDay = (key: string) => {
  const [y, m, d] = key.split("-").map(Number);
  return SHORT.format(new Date(Date.UTC(y, m - 1, d)));
};

/**
 * "This month", "Mar 3, 2026 – Apr 1, 2026", "From Mar 3, 2026", "Until Apr 1, 2026".
 * `compact` (for the chip) leaves the year off when every day is in the current year: "Mar 3 – Apr 1".
 */
export function rangeLabel(f: Pick<JobsFilter, "range" | "from" | "to">, compact = false, now = new Date()): string {
  if (f.range !== "custom") return RANGE_OPTIONS.find((o) => o.key === f.range)?.label ?? "All time";
  const thisYear = String(new TZDate(now.getTime(), SERVICE_ZONE).getFullYear());
  const bare = compact && [f.from, f.to].filter(Boolean).every((d) => d.startsWith(thisYear));
  const day = (key: string) => (bare ? shortDay(key).replace(/, \d{4}$/, "") : shortDay(key));
  if (f.from && f.to) return f.from === f.to ? day(f.from) : `${day(f.from)} – ${day(f.to)}`;
  if (f.from) return `From ${day(f.from)}`;
  if (f.to) return `Until ${day(f.to)}`;
  return "All time";
}

// ---------- Matching (used when the database has no paged function and the app filters itself) ----------
export interface ListRow {
  id: string;
  status: JobStatus;
  scheduled_window: string;
  address?: string | null;
  customer_name?: string | null;
  crew_name?: string | null;
  estimated_price: number;
  crew_payout: number;
}

export const tabStatuses = (tab: JobsTab): JobStatus[] | null => (tab === "all" ? null : tab === "active" ? ACTIVE_STATUSES : [tab]);

export function matchesSearch(row: Pick<ListRow, "address" | "customer_name" | "crew_name">, q: string): boolean {
  const needle = cleanSearch(q).toLowerCase();
  if (!needle) return true;
  return [row.customer_name, row.address, row.crew_name].some((v) => (v ?? "").toLowerCase().includes(needle));
}

export function inRange(row: Pick<ListRow, "scheduled_window">, bounds: Pick<RangeBounds, "from" | "to">): boolean {
  const t = new Date(row.scheduled_window).getTime();
  if (bounds.from && t < new Date(bounds.from).getTime()) return false;
  if (bounds.to && t >= new Date(bounds.to).getTime()) return false;
  return true;
}

export interface TabSummary {
  count: number;
  value: number;
  payouts: number;
  take: number;
}
/** Badge and money per tab, for the search and dates in force (the status tab doesn't change it). */
export type JobsSummary = Partial<Record<JobsTab, TabSummary>>;
export const NO_SUMMARY: TabSummary = { count: 0, value: 0, payouts: 0, take: 0 };

const r2 = (n: number) => Math.round(n * 100) / 100;
const tabSummary = (v: unknown): TabSummary => {
  const o = (v ?? {}) as Record<string, unknown>;
  const n = (x: unknown) => (Number.isFinite(Number(x)) ? Number(x) : 0);
  const value = n(o.value), payouts = n(o.payout);
  return { count: Math.max(0, Math.floor(n(o.count))), value, payouts, take: o.take == null ? r2(value - payouts) : n(o.take) };
};

/** `owner_jobs_counts()` → per-tab summary. Tolerates missing parts (an empty database returns no statuses). */
export function summaryFromCounts(raw: unknown): JobsSummary {
  const o = (raw ?? {}) as { all?: unknown; active?: unknown; by_status?: Record<string, unknown> };
  const out: JobsSummary = { all: tabSummary(o.all), active: tabSummary(o.active) };
  for (const s of JOB_STATUSES) if (o.by_status?.[s]) out[s] = tabSummary(o.by_status[s]);
  return out;
}

/** The three header figures for a tab. The Cancelled tab shows zero, as it always has: nothing was earned. */
export function tabTotals(summary: JobsSummary, tab: JobsTab): TabSummary {
  const t = summary[tab] ?? NO_SUMMARY;
  return tab === "cancelled" ? { ...t, value: 0, payouts: 0, take: 0 } : t;
}

/** Newest scheduled first, then id, both descending: the order of `owner_jobs_page`. */
export function compareRows(a: Pick<ListRow, "id" | "scheduled_window">, b: Pick<ListRow, "id" | "scheduled_window">): number {
  const d = new Date(b.scheduled_window).getTime() - new Date(a.scheduled_window).getTime();
  return d || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/** The rows a filter shows, in list order (the fallback for a database without the paged function). */
export function filterLocally<T extends ListRow>(all: T[], f: JobsFilter, now = new Date()): T[] {
  const bounds = rangeBounds(f, now);
  const statuses = tabStatuses(f.tab);
  return all.filter((r) => matchesSearch(r, f.q) && inRange(r, bounds) && (!statuses || statuses.includes(r.status))).sort(compareRows);
}

/** What `owner_jobs_counts` reports, worked out from a full list. */
export function summarizeLocally<T extends ListRow>(all: T[], f: Pick<JobsFilter, "q" | "range" | "from" | "to">, now = new Date()): JobsSummary {
  const bounds = rangeBounds(f, now);
  const out: JobsSummary = { all: { ...NO_SUMMARY }, active: { ...NO_SUMMARY } };
  const add = (t: TabSummary, r: ListRow, money = true) => {
    t.count++;
    if (!money) return;
    t.value = r2(t.value + r.estimated_price);
    t.payouts = r2(t.payouts + r.crew_payout);
    t.take = r2(t.value - t.payouts);
  };
  for (const r of all) {
    if (!matchesSearch(r, f.q) || !inRange(r, bounds)) continue;
    add(out.all!, r, r.status !== "cancelled");
    if (ACTIVE_STATUSES.includes(r.status)) add(out.active!, r);
    add((out[r.status] ??= { ...NO_SUMMARY }), r);
  }
  return out;
}

// ---------- Paging state ----------
export interface PageOf<T> {
  rows: T[];
  hasMore: boolean;
  /** Opaque: hand it back to get the page after this one. */
  cursor: unknown;
}

export interface PagedState<T> {
  /** Which filter these rows answer (as `filterQuery`), so a late answer for another filter is dropped. */
  key: string;
  rows: T[];
  hasMore: boolean;
  cursor: unknown;
  summary: JobsSummary;
  /** "loading": nothing to show yet for this filter. "more": fetching the next page. */
  phase: "loading" | "ready" | "more";
  error: string | null;
}

export const initialPaged = <T,>(key: string): PagedState<T> => ({ key, rows: [], hasMore: false, cursor: null, summary: {}, phase: "loading", error: null });

export type PagedAction<T> =
  /** The filter changed: start over (the old tab counts stay up until the new ones arrive). */
  | { type: "filter"; key: string }
  | { type: "more"; key: string }
  /** The first page (and the counts) arrived. `refresh` = a realtime refetch over rows already on screen. */
  | { type: "first"; key: string; page: PageOf<T>; summary: JobsSummary; refresh?: boolean }
  /** The page after `cursor` arrived. */
  | { type: "next"; key: string; after: unknown; page: PageOf<T> }
  /** One row changed (realtime): update it where it stands. `null` = it was deleted. */
  | { type: "patch"; id: string; row: Partial<T> | null }
  | { type: "failed"; key: string; message: string };

const dedupe = <T extends { id: string }>(rows: T[]) => {
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
};

export function pagedReducer<T extends Pick<ListRow, "id" | "scheduled_window">>(s: PagedState<T>, a: PagedAction<T>): PagedState<T> {
  switch (a.type) {
    case "filter":
      return a.key === s.key ? s : { ...initialPaged<T>(a.key), summary: s.summary };
    case "more":
      return a.key === s.key && s.phase === "ready" && s.hasMore ? { ...s, phase: "more", error: null } : s;
    case "failed":
      return a.key === s.key ? { ...s, phase: "ready", error: a.message } : s;
    case "patch": {
      if (!s.rows.some((r) => r.id === a.id)) return s;
      const row = a.row;
      return { ...s, rows: row ? s.rows.map((r) => (r.id === a.id ? { ...r, ...row } : r)) : s.rows.filter((r) => r.id !== a.id) };
    }
    case "first": {
      if (a.key !== s.key) return s; // an answer for a filter that is no longer on screen
      const { page } = a;
      if (!a.refresh || s.phase === "loading" || !s.rows.length)
        return { key: s.key, rows: dedupe(page.rows), hasMore: page.hasMore, cursor: page.cursor, summary: a.summary, phase: "ready", error: null };
      // A fresh first page over what is loaded: everything down to its last row comes from the
      // fresh page (new, changed and removed rows), the rows below it stay as they are.
      const last = page.rows[page.rows.length - 1];
      const ids = new Set(page.rows.map((r) => r.id));
      const below = last && page.hasMore ? s.rows.filter((r) => !ids.has(r.id) && compareRows(r, last) > 0) : [];
      return {
        ...s,
        rows: [...dedupe(page.rows), ...below],
        // Nothing below the fresh page was kept: carry on from the fresh page's own cursor.
        hasMore: below.length ? s.hasMore : page.hasMore,
        cursor: below.length ? s.cursor : page.cursor,
        summary: a.summary,
        error: null,
      };
    }
    case "next": {
      if (a.key !== s.key) return s;
      if (a.after !== s.cursor) return s.phase === "more" ? { ...s, phase: "ready" } : s; // the list moved on meanwhile: the sentinel asks again
      return { ...s, rows: dedupe([...s.rows, ...a.page.rows]), hasMore: a.page.hasMore, cursor: a.page.cursor, phase: "ready", error: null };
    }
  }
}

/** "Showing 30 of 505", "Showing all 12", "Showing 1 job". */
export function resultCount(shown: number, total: number): string {
  // The count and the rows come from two calls; never claim fewer than what is on screen.
  const all = Math.max(total, shown);
  if (all <= 0) return "No jobs";
  if (shown >= all) return all === 1 ? "Showing 1 job" : `Showing all ${all.toLocaleString("en-US")}`;
  return `Showing ${shown.toLocaleString("en-US")} of ${all.toLocaleString("en-US")}`;
}

/** Client-side paging for lists that are already in memory (cleaner's and customer's past cleans). */
export function visibleSlice<T>(list: T[], pages: number, size = PAGE_SIZE): { shown: T[]; rest: number } {
  const n = Math.max(1, Math.floor(pages)) * size;
  return { shown: list.slice(0, n), rest: Math.max(0, list.length - n) };
}
