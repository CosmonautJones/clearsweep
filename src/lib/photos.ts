"use client";

import imageCompression from "browser-image-compression";
import { supabase } from "./supabase";

/**
 * Compress an image client-side and upload to the public `job-photos` bucket.
 * Path must start with the user's id (enforced by storage RLS).
 * Returns the public URL.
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
  const sb = supabase();
  const { error } = await sb.storage.from("job-photos").upload(path, compressed, {
    contentType: "image/jpeg",
    cacheControl: "31536000",
    upsert: false,
  });
  if (error) throw error;
  return sb.storage.from("job-photos").getPublicUrl(path).data.publicUrl;
}
