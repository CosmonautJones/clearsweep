"use client";

import { useEffect, useMemo, useState } from "react";
import imageCompression from "browser-image-compression";
import { supabase } from "./supabase";
import { isStorageRef, parseStorageRef, PHOTO_BUCKET, SignedUrlCache, toStorageRef } from "./photoRefs";

export { isStorageRef } from "./photoRefs";

/**
 * Compress an image client-side and upload it to the private `job-photos` bucket.
 * Path must start with the user's id (enforced by storage RLS).
 * Returns a reference (`sb://job-photos/<path>`), not a link: show it with `usePhotoUrl` / `<PhotoImg>`.
 */
export async function uploadPhoto(file: File, userId: string, folder = "misc"): Promise<string> {
  const compressed = await imageCompression(file, {
    maxSizeMB: 0.6,
    maxWidthOrHeight: 1600,
    useWebWorker: true,
    fileType: "image/jpeg",
    initialQuality: 0.8,
  });
  const path = `${userId}/${folder}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.jpg`;
  const { error } = await supabase().storage.from(PHOTO_BUCKET).upload(path, compressed, {
    contentType: "image/jpeg",
    cacheControl: "3600",
    upsert: false,
  });
  if (error) throw error;
  return toStorageRef(PHOTO_BUCKET, path);
}

// ---------- signed URLs ----------

const SIGNED_SECONDS = 3600;
const FAILURE_MS = 15_000;
const cache = new SignedUrlCache();
/** Refs being signed right now (shared by everyone who asks meanwhile). */
const inflight = new Map<string, Promise<string | null>>();
/** Refs that just failed, so a broken photo isn't re-requested on every render. */
const failed = new Map<string, number>();
let queue: { ref: string; path: string; done: (url: string | null) => void }[] = [];
let flushTimer: ReturnType<typeof setTimeout> | null = null;

async function flush() {
  flushTimer = null;
  const batch = queue;
  queue = [];
  if (!batch.length) return;
  const urls = new Map<string, string>();
  try {
    const { data } = await supabase().storage.from(PHOTO_BUCKET).createSignedUrls(batch.map((b) => b.path), SIGNED_SECONDS);
    for (const row of data ?? []) if (row.path && row.signedUrl && !row.error) urls.set(row.path, row.signedUrl);
  } catch {
    // Every ref in the batch resolves to "unavailable" below.
  }
  for (const b of batch) {
    const url = urls.get(b.path) ?? null;
    if (url) cache.set(b.ref, url, SIGNED_SECONDS * 1000);
    else failed.set(b.ref, Date.now() + FAILURE_MS);
    inflight.delete(b.ref);
    b.done(url);
  }
}

function sign(ref: string): Promise<string | null> {
  const cached = cache.get(ref);
  if (cached) return Promise.resolve(cached);
  const running = inflight.get(ref);
  if (running) return running;
  const parsed = parseStorageRef(ref);
  // Only our own bucket is ever signed, whatever a stored value says.
  if (!parsed || parsed.bucket !== PHOTO_BUCKET) return Promise.resolve(null);
  const until = failed.get(ref);
  if (until) {
    if (until > Date.now()) return Promise.resolve(null);
    failed.delete(ref);
  }
  const p = new Promise<string | null>((done) => {
    queue.push({ ref, path: parsed.path, done });
    // One request for every photo asked for in the same tick (a whole room feed, a job list…).
    flushTimer ??= setTimeout(flush, 0);
  });
  inflight.set(ref, p);
  return p;
}

/**
 * Turn stored photo values into something an <img> can load. `sb://` refs become signed URLs
 * (1 h, cached in memory, batched, concurrent calls share one request); any other value
 * (`/demo/…`, older `https://…` links) is returned untouched. Refs that can't be signed are left out.
 */
export async function resolvePhotoUrls(refs: string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  await Promise.all(
    [...new Set(refs)].map(async (ref) => {
      if (!ref) return;
      if (!isStorageRef(ref)) {
        out[ref] = ref;
        return;
      }
      const url = await sign(ref);
      if (url) out[ref] = url;
    }),
  );
  return out;
}

/** Forget a signed URL (e.g. the image failed to load) so the next resolve asks for a fresh one. */
export function forgetPhotoUrl(ref: string) {
  cache.delete(ref);
  failed.delete(ref);
}

export type PhotoState = { url: string | undefined; status: "empty" | "loading" | "ready" | "error" };

const peek = (ref: string): string | undefined => (isStorageRef(ref) ? cache.get(ref) : ref);

/** Resolve several stored photo values at once. `urls` has an entry for each one that is ready. */
export function usePhotoUrls(refs: readonly (string | null | undefined)[], attempt = 0) {
  const key = JSON.stringify([...new Set(refs.filter((r): r is string => !!r))].sort());
  const list = useMemo(() => JSON.parse(key) as string[], [key]);
  const [result, setResult] = useState<{ key: string; attempt: number; urls: Record<string, string> } | null>(null);
  useEffect(() => {
    if (!list.some(isStorageRef)) return;
    let alive = true;
    void resolvePhotoUrls(list).then((urls) => alive && setResult({ key, attempt, urls }));
    return () => {
      alive = false;
    };
  }, [key, list, attempt]);
  const settled = result?.key === key && result.attempt === attempt ? result.urls : null;
  const urls: Record<string, string> = {};
  for (const ref of list) {
    const url = settled ? settled[ref] : peek(ref);
    if (url) urls[ref] = url;
  }
  return { urls, loading: !settled && list.some((r) => !urls[r]), failed: settled ? list.filter((r) => !settled[r]) : [] };
}

/** Like `usePhotoUrl`, with the loading / error state needed to draw a skeleton or "Photo unavailable". */
export function usePhoto(ref: string | null | undefined, attempt = 0): PhotoState {
  const { urls, loading } = usePhotoUrls([ref], attempt);
  if (!ref) return { url: undefined, status: "empty" };
  const url = urls[ref];
  return url ? { url, status: "ready" } : { url: undefined, status: loading ? "loading" : "error" };
}

/** Loadable URL for a stored photo value, or undefined while it is being signed / when it can't be shown. */
export function usePhotoUrl(ref?: string | null): string | undefined {
  return usePhoto(ref).url;
}
