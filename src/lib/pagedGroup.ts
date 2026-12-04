// One paged list from the 0.8.1 database functions (`crew_jobs_page`, `customer_jobs_page`): reading
// the envelope, adding the next page, and laying a fresh first page over what is loaded.
// Pure; unit-tested in pagedGroup.test.ts. The owner's Jobs screen has its own state in jobsList.ts.

export interface PageCursor {
  before: string;
  beforeId: string;
}

export interface Group<T> {
  rows: T[];
  hasMore: boolean;
  cursor: PageCursor | null;
}

export const EMPTY_GROUP: Group<never> = { rows: [], hasMore: false, cursor: null };

/** `{ rows, has_more, next_before, next_before_id }` → a group. A page that can't say where it ends has no more. */
export function readPage<T>(raw: unknown, map: (row: Record<string, unknown>) => T): Group<T> {
  const d = (raw ?? {}) as { rows?: unknown; has_more?: unknown; next_before?: unknown; next_before_id?: unknown };
  const rows = (Array.isArray(d.rows) ? (d.rows as Record<string, unknown>[]) : []).filter((r) => r && typeof r === "object").map(map);
  const more = d.has_more === true && typeof d.next_before === "string" && typeof d.next_before_id === "string";
  return { rows, hasMore: more, cursor: more ? { before: d.next_before as string, beforeId: d.next_before_id as string } : null };
}

type Keyed = { id: string; sort_at?: string | null };
const dedupe = <T extends Keyed>(rows: T[]) => {
  const seen = new Set<string>();
  return rows.filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)));
};

/** Newest `sort_at` first, then id, both descending: the order of the paged groups. */
export function bySortAtDesc(a: Keyed, b: Keyed): number {
  const d = new Date(b.sort_at ?? 0).getTime() - new Date(a.sort_at ?? 0).getTime();
  return d || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

export const appendPage = <T extends Keyed>(g: Group<T>, page: Group<T>): Group<T> => ({ rows: dedupe([...g.rows, ...page.rows]), hasMore: page.hasMore, cursor: page.cursor });

/**
 * A fresh first page over a list that may be several pages long (a realtime refetch): everything down
 * to the fresh page's last row comes from it, rows already loaded below that stay, and "load more"
 * carries on from where it was.
 */
export function refreshFirst<T extends Keyed>(g: Group<T>, fresh: Group<T>): Group<T> {
  const last = fresh.rows[fresh.rows.length - 1];
  if (!last || !fresh.hasMore) return { ...fresh, rows: dedupe(fresh.rows) };
  const ids = new Set(fresh.rows.map((r) => r.id));
  const below = g.rows.filter((r) => !ids.has(r.id) && bySortAtDesc(r, last) > 0);
  return below.length ? { rows: [...dedupe(fresh.rows), ...below], hasMore: g.hasMore, cursor: g.cursor } : { ...fresh, rows: dedupe(fresh.rows) };
}
