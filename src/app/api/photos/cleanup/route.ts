import { createClient } from "@supabase/supabase-js";
import { secretMatches } from "@/lib/notify/auth";
import { PHOTO_CLEANUP_BUCKET, runPhotoCleanup, type CleanupDb } from "@/lib/server/photoCleanup";
import { serverEnv } from "@/lib/server/env";
import { json } from "@/lib/server/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

function supabaseCleanup(url: string, serviceKey: string): CleanupDb {
  const sb = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false } });
  return {
    async due(limit) {
      const { data, error } = await sb.rpc("photo_cleanup_batch", { p_limit: limit });
      if (error) throw new Error("listing failed");
      return ((data ?? {}) as { paths?: unknown }).paths as string[];
    },
    async remove(paths) {
      const { data, error } = await sb.storage.from(PHOTO_CLEANUP_BUCKET).remove(paths);
      if (error) throw new Error("storage remove failed");
      return (data ?? []).map((f) => f.name);
    },
    async forget(paths) {
      const { data, error } = await sb.rpc("photo_cleanup_forget", { p_paths: paths });
      if (error) throw new Error("forget failed");
      return typeof data === "number" ? data : 0;
    },
  };
}

/**
 * POST /api/photos/cleanup — called weekly by the database (cron `clearsweep-photo-cleanup`, pg_net) with
 * `x-notify-secret`. Deletes photos past the keep period and abandoned uploads → `{removed, forgotten, batches, more}`.
 */
export async function POST(request: Request) {
  const secret = serverEnv("NOTIFY_SECRET");
  const serviceKey = serverEnv("SUPABASE_SERVICE_ROLE_KEY");
  const url = serverEnv("NEXT_PUBLIC_SUPABASE_URL");
  if (!secret || !serviceKey || !url) return json({ error: "Photo cleanup is not configured" }, 503);
  if (!secretMatches(request.headers.get("x-notify-secret"), secret)) return json({ error: "Unauthorized" }, 401);
  try {
    return json(await runPhotoCleanup(supabaseCleanup(url, serviceKey)));
  } catch (e) {
    // Only the failing step is logged, never a path.
    console.error(`photos: cleanup ${e instanceof Error ? e.message : "failed"}`);
    return json({ error: "Photo cleanup failed" }, 500);
  }
}
