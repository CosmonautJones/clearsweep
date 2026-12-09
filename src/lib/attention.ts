// The owner's "Needs attention now" box (1.5.0): turns the overdue lists from
// owner_overview_insights() into rows. Pure, so it is unit-tested in attention.test.ts.

export interface AttentionJob {
  id: string;
  scheduled_window: string;
  address: string;
  customer_name: string | null;
  crew_name?: string | null;
  estimated_price: number;
}

export type AttentionKind = "late_start" | "missed_unfilled" | "unassigned_soon";

export interface AttentionRow {
  kind: AttentionKind;
  job: AttentionJob;
  title: string;
  action: string;
}

/** Keeps only well-formed rows from an untrusted RPC field. */
export function attentionList(value: unknown): AttentionJob[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (v): v is AttentionJob =>
      !!v && typeof v === "object" && typeof (v as AttentionJob).id === "string" && typeof (v as AttentionJob).scheduled_window === "string",
  );
}

/** A count from the RPC, never smaller than the list it came with. */
export function attentionCount(value: unknown, list: unknown[]): number {
  const n = Number(value);
  return Math.max(Number.isFinite(n) && n > 0 ? Math.floor(n) : 0, list.length);
}

/**
 * The rows to show, most urgent first: a booked clean that hasn't started, then a clean whose time
 * passed with no cleaner, then one coming up with no cleaner. At most `max` rows.
 */
export function attentionRows(
  lists: { late_starts: AttentionJob[]; missed_unfilled: AttentionJob[]; unassigned_24h: AttentionJob[] },
  max = 6,
): AttentionRow[] {
  const who = (j: AttentionJob) => j.customer_name?.trim() || "Customer";
  const rows: AttentionRow[] = [
    ...lists.late_starts.map((job) => ({
      kind: "late_start" as const,
      job,
      title: `Not started · ${who(job)}${job.crew_name?.trim() ? ` · ${job.crew_name.trim()}` : ""}`,
      action: "Check in →",
    })),
    ...lists.missed_unfilled.map((job) => ({
      kind: "missed_unfilled" as const,
      job,
      title: `Time passed, no cleaner · ${who(job)}`,
      action: "Reschedule →",
    })),
    ...lists.unassigned_24h.map((job) => ({
      kind: "unassigned_soon" as const,
      job,
      title: `Unassigned in <24h · ${who(job)}`,
      action: "Assign →",
    })),
  ];
  return rows.slice(0, Math.max(0, max));
}
