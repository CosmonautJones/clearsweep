const FINISHED = new Set(["completed", "cancelled"]);

/**
 * Realtime filter for the rooms of the customer's cleans that are still under way (at most 100, the
 * Realtime server's limit for `in`), or null when there are none. Finished cleans' rooms don't change.
 */
export function liveRoomFilter(jobs: { id: string; status: string }[] | null | undefined): string | null {
  const ids = [...new Set((jobs ?? []).filter((j) => !FINISHED.has(j.status)).map((j) => j.id))].sort().slice(0, 100);
  return ids.length ? `job_id=in.(${ids.join(",")})` : null;
}
