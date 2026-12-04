import { describe, expect, it } from "vitest";
import {
  DEFAULT_FILTER,
  activeFilterCount,
  cleanSearch,
  filterQuery,
  compareRows,
  filterLocally,
  initialPaged,
  isDefaultFilter,
  pagedReducer,
  summarizeLocally,
  summaryFromCounts,
  tabTotals,
  parseFilter,
  rangeBounds,
  rangeLabel,
  resultCount,
  sameFilter,
  visibleSlice,
  type JobsFilter,
  type JobsSummary,
  type ListRow,
  type PageOf,
  type PagedState,
} from "./jobsList";
import type { JobStatus } from "./types";

const q = (s: string) => new URLSearchParams(s);
const f = (over: Partial<JobsFilter> = {}): JobsFilter => ({ ...DEFAULT_FILTER, ...over });

describe("filter ↔ URL", () => {
  it("the default filter has no query string", () => {
    expect(filterQuery(DEFAULT_FILTER)).toBe("");
    expect(parseFilter(q(""))).toEqual(DEFAULT_FILTER);
    expect(isDefaultFilter(DEFAULT_FILTER)).toBe(true);
  });

  it("round-trips every part", () => {
    const filter = f({ tab: "completed", q: "Maria Chen", range: "custom", from: "2026-09-01", to: "2026-09-30" });
    const s = filterQuery(filter);
    expect(s).toBe("?status=completed&q=Maria+Chen&range=custom&from=2026-09-01&to=2026-09-30");
    expect(parseFilter(q(s.slice(1)))).toEqual(filter);
  });

  it("round-trips the presets and the Active tab", () => {
    for (const range of ["week", "month", "3months"] as const) {
      const filter = f({ tab: "active", range });
      expect(parseFilter(q(filterQuery(filter).slice(1)))).toEqual(filter);
    }
  });

  it("ignores values it doesn't know", () => {
    expect(parseFilter(q("status=bogus&range=decade&from=yesterday"))).toEqual(DEFAULT_FILTER);
    expect(parseFilter(q("range=custom&from=2026-02-31"))).toEqual(DEFAULT_FILTER); // not a real day
    expect(parseFilter(q("range=month&from=2026-01-01")).from).toBe(""); // from/to only count with custom
  });

  it("swaps a custom range given the wrong way round", () => {
    expect(parseFilter(q("range=custom&from=2026-10-09&to=2026-10-01"))).toMatchObject({ from: "2026-10-01", to: "2026-10-09" });
  });

  it("keeps a one-ended custom range", () => {
    const filter = parseFilter(q("range=custom&from=2026-10-01"));
    expect(filter).toMatchObject({ range: "custom", from: "2026-10-01", to: "" });
    expect(filterQuery(filter)).toBe("?range=custom&from=2026-10-01");
  });

  it("keeps parameters it doesn't own (the linked job, the theme) and drops stale ones of its own", () => {
    const current = q("job=abc&status=open&theme=ocean&q=old");
    expect(filterQuery(f({ q: "new" }), current)).toBe("?job=abc&theme=ocean&q=new");
    expect(filterQuery(DEFAULT_FILTER, current)).toBe("?job=abc&theme=ocean");
  });

  it("trims and caps search text, and treats spacing as the same search", () => {
    expect(cleanSearch("  maria   chen ")).toBe("maria chen");
    expect(cleanSearch("x".repeat(200))).toHaveLength(80);
    expect(sameFilter(f({ q: "maria " }), f({ q: " maria" }))).toBe(true);
    expect(sameFilter(f({ q: "maria" }), f({ q: "mario" }))).toBe(false);
    expect(filterQuery(f({ q: "   " }))).toBe("");
  });

  it("counts the filters that are on", () => {
    expect(activeFilterCount(DEFAULT_FILTER)).toBe(0);
    expect(activeFilterCount(f({ tab: "open", q: "a", range: "week" }))).toBe(3);
    expect(activeFilterCount(f({ range: "custom" }))).toBe(0);
  });
});

describe("date ranges (America/Detroit)", () => {
  // Wednesday 2 December 2026, 10:00 in Detroit (EST, UTC−5).
  const now = new Date("2026-12-02T15:00:00Z");

  it("all time has no bounds", () => {
    expect(rangeBounds(f(), now)).toEqual({ from: null, to: null, fromDay: null, toDay: null });
  });

  it("this week is Monday to Sunday", () => {
    expect(rangeBounds(f({ range: "week" }), now)).toEqual({
      from: "2026-11-30T05:00:00.000Z",
      to: "2026-12-07T05:00:00.000Z",
      fromDay: "2026-11-30",
      toDay: "2026-12-06",
    });
    // A Sunday still belongs to the week that started the Monday before.
    expect(rangeBounds(f({ range: "week" }), new Date("2026-12-06T20:00:00Z")).fromDay).toBe("2026-11-30");
  });

  it("this month is the calendar month", () => {
    expect(rangeBounds(f({ range: "month" }), now)).toMatchObject({ fromDay: "2026-12-01", toDay: "2026-12-31", to: "2027-01-01T05:00:00.000Z" });
  });

  it("last 3 months runs from the same day three months ago to the end of today", () => {
    expect(rangeBounds(f({ range: "3months" }), now)).toMatchObject({
      fromDay: "2026-09-02",
      toDay: "2026-12-02",
      from: "2026-09-02T04:00:00.000Z", // EDT in September
      to: "2026-12-03T05:00:00.000Z",
    });
    // 31 May → 28 February, not 3 March.
    expect(rangeBounds(f({ range: "3months" }), new Date("2027-05-31T15:00:00Z")).fromDay).toBe("2027-02-28");
  });

  it("uses the Detroit day late at night, not the UTC one", () => {
    // 23:30 on 30 November in Detroit is already 1 December in UTC.
    expect(rangeBounds(f({ range: "month" }), new Date("2026-12-01T04:30:00Z")).fromDay).toBe("2026-11-01");
  });

  it("a custom range includes both chosen days and crosses the clock change", () => {
    expect(rangeBounds(f({ range: "custom", from: "2026-10-30", to: "2026-11-02" }), now)).toEqual({
      from: "2026-10-30T04:00:00.000Z",
      to: "2026-11-03T05:00:00.000Z",
      fromDay: "2026-10-30",
      toDay: "2026-11-02",
    });
    expect(rangeBounds(f({ range: "custom", from: "2026-10-30" }), now)).toMatchObject({ to: null, toDay: null });
    expect(rangeBounds(f({ range: "custom", to: "2026-10-30" }), now)).toMatchObject({ from: null, to: "2026-10-31T04:00:00.000Z" });
  });

  it("labels", () => {
    expect(rangeLabel(f())).toBe("All time");
    expect(rangeLabel(f({ range: "3months" }))).toBe("Last 3 months");
    expect(rangeLabel(f({ range: "custom", from: "2026-10-30", to: "2026-11-02" }))).toBe("Oct 30, 2026 – Nov 2, 2026");
    expect(rangeLabel(f({ range: "custom", from: "2026-10-30" }))).toBe("From Oct 30, 2026");
    expect(rangeLabel(f({ range: "custom", to: "2026-10-30" }))).toBe("Until Oct 30, 2026");
    expect(rangeLabel(f({ range: "custom", from: "2026-10-30", to: "2026-10-30" }))).toBe("Oct 30, 2026");
    // The chip is short: no year while everything is in the current one.
    expect(rangeLabel(f({ range: "custom", from: "2026-10-30", to: "2026-11-02" }), true, now)).toBe("Oct 30 – Nov 2");
    expect(rangeLabel(f({ range: "custom", from: "2026-10-30" }), true, now)).toBe("From Oct 30");
    expect(rangeLabel(f({ range: "custom", from: "2025-12-30", to: "2026-01-02" }), true, now)).toBe("Dec 30, 2025 – Jan 2, 2026");
  });
});

const row = (i: number, status: JobStatus = "completed", over: Partial<ListRow> = {}): ListRow => ({
  id: `j${i}`,
  status,
  scheduled_window: new Date(Date.UTC(2026, 8, 1 + i, 14)).toISOString(),
  address: `${i} Packard St, Ann Arbor`,
  customer_name: `Customer ${i}`,
  crew_name: i % 2 ? "Jordan Lee" : "Dee Carter",
  estimated_price: 100,
  crew_payout: 60,
  ...over,
});

describe("local fallback (a database without the paged function)", () => {
  const now = new Date("2026-12-02T15:00:00Z");
  const all = [
    ...Array.from({ length: 70 }, (_, i) => row(i)),
    row(100, "open", { customer_name: "Maria Chen", crew_name: null }),
    row(101, "accepted", { customer_name: "Dev Patel", address: "9 Huron River Dr, Ypsilanti" }),
    row(102, "cancelled", { customer_name: "Maria Chen" }),
  ];

  it("lists newest scheduled first", () => {
    const rows = filterLocally(all, DEFAULT_FILTER, now);
    expect(rows).toHaveLength(73);
    expect(rows.slice(0, 3).map((r) => r.id)).toEqual(["j102", "j101", "j100"]);
    expect([...rows].sort(compareRows)).toEqual(rows);
  });

  it("breaks ties on the id, descending, like the database", () => {
    const t = "2026-09-01T14:00:00.000Z";
    expect([row(1, "open", { id: "a", scheduled_window: t }), row(2, "open", { id: "b", scheduled_window: t })].sort(compareRows).map((r) => r.id)).toEqual(["b", "a"]);
  });

  it("totals cover every matching row but leave cancelled cleans out of All", () => {
    const sum = summarizeLocally(all, DEFAULT_FILTER, now);
    expect(sum.all).toEqual({ count: 73, value: 7200, payouts: 4320, take: 2880 });
    expect(sum.cancelled).toEqual({ count: 1, value: 100, payouts: 60, take: 40 });
    expect(tabTotals(sum, "cancelled")).toEqual({ count: 1, value: 0, payouts: 0, take: 0 }); // the screen shows zero there
    expect(tabTotals(sum, "touch_up")).toEqual({ count: 0, value: 0, payouts: 0, take: 0 });
  });

  it("tab counts follow search and dates but not the tab", () => {
    expect(filterLocally(all, f({ tab: "open", q: "maria" }), now)).toHaveLength(1);
    const sum = summarizeLocally(all, f({ tab: "open", q: "maria" }), now);
    expect(Object.fromEntries(Object.entries(sum).map(([k, v]) => [k, v!.count]))).toEqual({ all: 2, active: 0, open: 1, cancelled: 1 });
  });

  it("searches customer, address and cleaner, whatever the case", () => {
    expect(filterLocally(all, f({ q: "HURON" }), now)).toHaveLength(1);
    expect(filterLocally(all, f({ q: "dee carter" }), now)).toHaveLength(36);
    expect(filterLocally(all, f({ q: "nobody" }), now)).toHaveLength(0);
  });

  it("the Active tab is every assigned, unfinished status", () => {
    expect(filterLocally(all, f({ tab: "active" }), now).map((r) => r.id)).toEqual(["j101"]);
    expect(summarizeLocally(all, DEFAULT_FILTER, now).active).toEqual({ count: 1, value: 100, payouts: 60, take: 40 });
  });

  it("filters by scheduled day, end day included", () => {
    const rows = filterLocally(all, f({ range: "custom", from: "2026-09-01", to: "2026-09-03" }), now);
    expect(rows.map((r) => r.id)).toEqual(["j2", "j1", "j0"]);
  });
});

describe("owner_jobs_counts → summary", () => {
  it("reads every tab and renames payout", () => {
    const sum = summaryFromCounts({
      all: { count: 609, value: 151234.5, payout: 113000.25, take: 38234.25, deposit: 70000 },
      active: { count: 14, value: 3000, payout: 2000, take: 1000, deposit: 0 },
      by_status: { open: { count: 3, value: 600, payout: 400, take: 200 }, cancelled: { count: 40, value: 9000, payout: 6000, take: 3000 } },
    });
    expect(sum.all).toEqual({ count: 609, value: 151234.5, payouts: 113000.25, take: 38234.25 });
    expect(sum.open?.count).toBe(3);
    expect(sum.completed).toBeUndefined();
    expect(tabTotals(sum, "cancelled").value).toBe(0);
  });

  it("survives an empty or odd answer", () => {
    expect(summaryFromCounts(null)).toEqual({ all: { count: 0, value: 0, payouts: 0, take: 0 }, active: { count: 0, value: 0, payouts: 0, take: 0 } });
    expect(summaryFromCounts({ all: { count: "7", value: "70.5", payout: "40" } }).all).toEqual({ count: 7, value: 70.5, payouts: 40, take: 30.5 });
  });
});

describe("paging state", () => {
  type R = { id: string; scheduled_window: string; v?: number };
  // j0 is the newest; higher numbers are older.
  const r = (i: number, v?: number): R => ({ id: `j${String(i).padStart(3, "0")}`, scheduled_window: new Date(Date.UTC(2026, 11, 1) - i * 3_600_000).toISOString(), v });
  const range = (from: number, n: number, v?: number) => Array.from({ length: n }, (_, i) => r(from + i, v));
  const page = (rows: R[], hasMore: boolean, cursor: unknown = hasMore ? `c:${rows[rows.length - 1]?.id}` : null): PageOf<R> => ({ rows, hasMore, cursor });
  const sum = (n: number): JobsSummary => ({ all: { count: n, value: n, payouts: 0, take: n } });
  const first = (n: number, total: number): PagedState<R> =>
    pagedReducer(initialPaged<R>("k"), { type: "first", key: "k", page: page(range(0, n), n < total), summary: sum(total) });
  const two = () => {
    const s = pagedReducer(first(30, 90), { type: "more", key: "k" });
    return pagedReducer(s, { type: "next", key: "k", after: s.cursor, page: page(range(30, 30), true) });
  };

  it("starts loading, then shows the first page", () => {
    expect(initialPaged("k").phase).toBe("loading");
    const s = first(30, 505);
    expect(s).toMatchObject({ phase: "ready", hasMore: true, cursor: "c:j029" });
    expect(s.rows).toHaveLength(30);
    expect(s.summary.all?.count).toBe(505);
  });

  it("appends the next page and stops at the end", () => {
    let s = pagedReducer(first(30, 45), { type: "more", key: "k" });
    expect(s.phase).toBe("more");
    s = pagedReducer(s, { type: "next", key: "k", after: s.cursor, page: page(range(30, 15), false) });
    expect(s.rows).toHaveLength(45);
    expect(s).toMatchObject({ phase: "ready", hasMore: false });
    expect(pagedReducer(s, { type: "more", key: "k" })).toBe(s); // nothing left: asking again does nothing
  });

  it("doesn't ask for a page twice at once", () => {
    const s = pagedReducer(first(30, 90), { type: "more", key: "k" });
    expect(pagedReducer(s, { type: "more", key: "k" })).toBe(s);
  });

  it("never shows a row twice", () => {
    const s = pagedReducer(first(30, 90), { type: "more", key: "k" });
    const next = pagedReducer(s, { type: "next", key: "k", after: s.cursor, page: page([r(29), ...range(30, 29)], true) });
    expect(new Set(next.rows.map((x) => x.id)).size).toBe(next.rows.length);
    expect(next.rows).toHaveLength(59);
  });

  it("drops answers for a filter that is no longer on screen", () => {
    const s = pagedReducer(first(30, 505), { type: "filter", key: "other" });
    expect(s).toMatchObject({ key: "other", phase: "loading", rows: [] });
    expect(s.summary.all?.count).toBe(505); // tabs keep their old counts until the new ones arrive
    expect(pagedReducer(s, { type: "first", key: "k", page: page(range(0, 30), true), summary: sum(1) })).toBe(s);
    expect(pagedReducer(s, { type: "next", key: "k", after: null, page: page(range(0, 30), true) })).toBe(s);
    expect(pagedReducer(s, { type: "failed", key: "k", message: "x" })).toBe(s);
    // The same filter again is not a restart.
    expect(pagedReducer(s, { type: "filter", key: "other" })).toBe(s);
  });

  it("ignores a next page asked for with an old cursor", () => {
    const s = pagedReducer(first(30, 505), { type: "more", key: "k" });
    const out = pagedReducer(s, { type: "next", key: "k", after: "c:stale", page: page(range(60, 30), true) });
    expect(out.rows).toHaveLength(30);
    expect(out.phase).toBe("ready");
  });

  it("a realtime refresh brings in a new job on top and keeps the pages below", () => {
    const before = two();
    expect(before.rows).toHaveLength(60);
    // A new job (newer than everything) arrives; the fresh first page now ends at j028.
    const fresh = [r(-1, 2), ...range(0, 29, 2)];
    const s = pagedReducer(before, { type: "first", key: "k", refresh: true, page: page(fresh, true), summary: sum(91) });
    expect(s.rows[0]).toMatchObject({ id: "j0-1", v: 2 });
    expect(s.rows[1].v).toBe(2); // rows in the fresh page are the fresh copies
    expect(s.rows).toHaveLength(61); // nothing lost: j029 is still there, below the fresh page
    expect(s.rows.map((x) => x.id)).toEqual([...fresh, ...range(29, 31)].map((x) => x.id));
    expect(s.cursor).toBe(before.cursor); // loading more carries on from where it was
    expect(s.summary.all?.count).toBe(91);
  });

  it("a refresh drops a job that left the filter from the first page", () => {
    const fresh = [...range(0, 5), ...range(6, 25)]; // j005 was cancelled / moved away
    const s = pagedReducer(two(), { type: "first", key: "k", refresh: true, page: page(fresh, true), summary: sum(89) });
    expect(s.rows.some((x) => x.id === "j005")).toBe(false);
    expect(s.rows).toHaveLength(59);
  });

  it("a refresh that now fits on one page replaces everything", () => {
    const s = pagedReducer(two(), { type: "first", key: "k", refresh: true, page: page(range(0, 12), false), summary: sum(12) });
    expect(s.rows).toHaveLength(12);
    expect(s).toMatchObject({ hasMore: false, cursor: null });
  });

  it("a refresh landing while the next page loads doesn't end that load", () => {
    const loading = pagedReducer(first(30, 90), { type: "more", key: "k" });
    const s = pagedReducer(loading, { type: "first", key: "k", refresh: true, page: page(range(0, 30), true), summary: sum(90) });
    expect(s.phase).toBe("more");
    const done = pagedReducer(s, { type: "next", key: "k", after: s.cursor, page: page(range(30, 30), true) });
    expect(done.rows).toHaveLength(60);
  });

  it("patches one changed row in place and removes a deleted one", () => {
    const s = pagedReducer(first(30, 90), { type: "patch", id: "j003", row: { v: 9 } });
    expect(s.rows[3]).toMatchObject({ id: "j003", v: 9 });
    expect(pagedReducer(s, { type: "patch", id: "j003", row: null }).rows).toHaveLength(29);
    expect(pagedReducer(s, { type: "patch", id: "not-loaded", row: { v: 1 } })).toBe(s);
  });

  it("a failure keeps the rows and says so", () => {
    const s = pagedReducer(pagedReducer(first(30, 90), { type: "more", key: "k" }), { type: "failed", key: "k", message: "offline" });
    expect(s).toMatchObject({ phase: "ready", error: "offline" });
    expect(s.rows).toHaveLength(30);
  });
});

describe("counts and slices", () => {
  it("result count", () => {
    expect(resultCount(30, 505)).toBe("Showing 30 of 505");
    expect(resultCount(30, 1505)).toBe("Showing 30 of 1,505");
    expect(resultCount(12, 12)).toBe("Showing all 12");
    expect(resultCount(1, 1)).toBe("Showing 1 job");
    expect(resultCount(0, 0)).toBe("No jobs");
    expect(resultCount(31, 30)).toBe("Showing all 31"); // counts lag a new row by a moment
  });

  it("client-side pages of 30", () => {
    const list = Array.from({ length: 67 }, (_, i) => i);
    expect(visibleSlice(list, 1)).toMatchObject({ rest: 37 });
    expect(visibleSlice(list, 1).shown).toHaveLength(30);
    expect(visibleSlice(list, 3)).toEqual({ shown: list, rest: 0 });
    expect(visibleSlice([], 1)).toEqual({ shown: [], rest: 0 });
  });
});
