import { describe, expect, it } from "vitest";
import { appendPage, bySortAtDesc, readPage, refreshFirst, type Group } from "./pagedGroup";

type R = { id: string; sort_at: string; v?: number };
const r = (i: number, v?: number): R => ({ id: `j${String(i).padStart(3, "0")}`, sort_at: new Date(Date.UTC(2026, 11, 1) - i * 3_600_000).toISOString(), v });
const range = (from: number, n: number, v?: number) => Array.from({ length: n }, (_, i) => r(from + i, v));
const group = (rows: R[], hasMore: boolean): Group<R> => ({ rows, hasMore, cursor: hasMore ? { before: rows[rows.length - 1].sort_at, beforeId: rows[rows.length - 1].id } : null });

describe("readPage", () => {
  const map = (x: Record<string, unknown>) => ({ id: String(x.id), sort_at: String(x.sort_at) });
  it("reads the envelope and its cursor", () => {
    const g = readPage({ rows: [{ id: "a", sort_at: "2026-12-01T00:00:00Z" }], has_more: true, next_before: "2026-12-01T00:00:00Z", next_before_id: "a" }, map);
    expect(g).toEqual({ rows: [{ id: "a", sort_at: "2026-12-01T00:00:00Z" }], hasMore: true, cursor: { before: "2026-12-01T00:00:00Z", beforeId: "a" } });
  });
  it("has no more without a usable cursor, and survives nonsense", () => {
    expect(readPage({ rows: [], has_more: true, next_before: null, next_before_id: null }, map)).toEqual({ rows: [], hasMore: false, cursor: null });
    expect(readPage(null, map)).toEqual({ rows: [], hasMore: false, cursor: null });
    expect(readPage({ rows: "x" }, map).rows).toEqual([]);
    expect(readPage({ rows: [null, { id: "a", sort_at: "s" }] }, map).rows).toHaveLength(1);
  });
});

describe("appendPage / refreshFirst", () => {
  it("appends without repeating a row", () => {
    const g = appendPage(group(range(0, 30), true), group([r(29), ...range(30, 29)], false));
    expect(g.rows).toHaveLength(59);
    expect(g.hasMore).toBe(false);
  });

  it("orders newest first, id descending on a tie", () => {
    expect([r(2), r(0), r(1)].sort(bySortAtDesc).map((x) => x.id)).toEqual(["j000", "j001", "j002"]);
    expect([{ id: "a", sort_at: "2026-01-01T00:00:00Z" }, { id: "b", sort_at: "2026-01-01T00:00:00Z" }].sort(bySortAtDesc).map((x) => x.id)).toEqual(["b", "a"]);
  });

  it("a fresh first page keeps the pages below it and their cursor", () => {
    const loaded = appendPage(group(range(0, 30), true), group(range(30, 30), true));
    const fresh = group([r(-1, 2), ...range(0, 29, 2)], true);
    const g = refreshFirst(loaded, fresh);
    expect(g.rows).toHaveLength(61);
    expect(g.rows[0].v).toBe(2);
    expect(g.rows.map((x) => x.id)).toEqual([...fresh.rows, ...range(29, 31)].map((x) => x.id));
    expect(g.cursor).toEqual(loaded.cursor);
  });

  it("a fresh page that is the whole list replaces everything", () => {
    const loaded = appendPage(group(range(0, 30), true), group(range(30, 30), true));
    expect(refreshFirst(loaded, group(range(0, 4), false))).toEqual(group(range(0, 4), false));
  });

  it("with only one page loaded the fresh page is simply the list", () => {
    const fresh = group(range(0, 30, 5), true);
    expect(refreshFirst(group(range(0, 30), true), fresh)).toEqual(fresh);
  });

  it("an empty fresh page empties the list", () => {
    expect(refreshFirst(group(range(0, 30), true), { rows: [], hasMore: false, cursor: null }).rows).toEqual([]);
  });
});
