"use client";

import { supabase } from "@/lib/supabase";

/**
 * Call an operations RPC without ever throwing: network failures come back as `error` too, so every
 * caller can hand the error straight to `opsErrorMessage` (lib/ops).
 */
export async function opsRpc<T = unknown>(name: string, args?: Record<string, unknown>): Promise<{ data: T | null; error: unknown }> {
  try {
    const { data, error } = await supabase().rpc(name, args);
    return error ? { data: null, error } : { data: data as T, error: null };
  } catch (e) {
    return { data: null, error: e ?? new Error("failed") };
  }
}
