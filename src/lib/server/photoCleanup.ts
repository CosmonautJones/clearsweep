// Weekly photo cleanup (1.8.0). The database says which files are due (`photo_cleanup_batch`): photos
// of cleans that finished more than `app_settings.photo_keep_days` ago, and uploads nothing uses a week
// later. This deletes them from Storage, then tells the database to forget them (`photo_cleanup_forget`).
// A batch is only forgotten once Storage has answered for it; if Storage fails, nothing is forgotten and the
// next run tries again. (A file Storage no longer has is forgotten too, so it doesn't come back every week;
// one that somehow stays behind is unreferenced and the orphan sweep removes it the week after.)

export const PHOTO_CLEANUP_BUCKET = "job-photos";
export const BATCH = 200;
export const MAX_BATCHES = 10;
const SAFE_PATH = /^[^/][^\\]*$/;

export interface CleanupDb {
  due(limit: number): Promise<string[]>;
  remove(paths: string[]): Promise<string[]>;
  forget(paths: string[]): Promise<number>;
}

export interface CleanupSummary {
  removed: number;
  forgotten: number;
  batches: number;
  more: boolean;
}

/** Only plain object paths inside the bucket: no leading slash, no `..` segments. */
export function safePaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) return [];
  return [...new Set(paths.filter((p): p is string => typeof p === "string" && SAFE_PATH.test(p) && !p.split("/").includes("..")))];
}

export async function runPhotoCleanup(db: CleanupDb, deadline = Date.now() + 45_000): Promise<CleanupSummary> {
  const out: CleanupSummary = { removed: 0, forgotten: 0, batches: 0, more: false };
  for (let i = 0; i < MAX_BATCHES; i++) {
    if (Date.now() > deadline) return { ...out, more: true };
    const due = safePaths(await db.due(BATCH));
    if (!due.length) return out;
    out.batches += 1;
    const removed = safePaths(await db.remove(due));
    out.removed += removed.length;
    out.forgotten += await db.forget(due);
    if (due.length < BATCH) return out;
  }
  return { ...out, more: true };
}
