"use client";

import { supabase } from "./supabase";

export const ENTRY_NOTES_MAX = 1000;

/**
 * Entry instructions for a job (door code, lockbox, pets). Row-level security only returns them to the
 * job's customer, its assigned cleaner and the owner. Any failure reads as "no notes", so pages keep
 * working for people who may not see them and on a database that doesn't have the table yet
 * (`available: false` in that last case, so there is nothing to offer editing for).
 */
export async function loadEntryNotes(jobId: string): Promise<{ notes: string | null; available: boolean }> {
  try {
    const { data, error } = await supabase().from("job_access").select("notes").eq("job_id", jobId).maybeSingle();
    if (error) return { notes: null, available: !["PGRST205", "42P01"].includes(error.code) };
    const notes = (data as { notes?: unknown } | null)?.notes;
    return { notes: typeof notes === "string" && notes.trim() ? notes : null, available: true };
  } catch {
    return { notes: null, available: true };
  }
}

export const readEntryNotes = async (jobId: string) => (await loadEntryNotes(jobId)).notes;

/** Save (or, with empty text, remove) the entry instructions. Only the job's customer may. Throws on failure. */
export async function saveEntryNotes(jobId: string, notes: string): Promise<void> {
  const { error } = await supabase().rpc("set_job_access", { p_job_id: jobId, p_notes: notes.trim().slice(0, ENTRY_NOTES_MAX) });
  if (error) throw error;
}

// Instructions typed during booking that couldn't be saved: kept for this tab only, so the clean's page can offer them again.
const unsavedKey = (jobId: string) => `clearsweep:entry-unsaved:${jobId}`;

export function rememberUnsavedEntry(jobId: string, notes: string) {
  try {
    sessionStorage.setItem(unsavedKey(jobId), notes);
  } catch {
    // Storage unavailable: the customer can still type them again on the clean's page.
  }
}

export function takeUnsavedEntry(jobId: string): string | null {
  try {
    return sessionStorage.getItem(unsavedKey(jobId));
  } catch {
    return null;
  }
}

export function clearUnsavedEntry(jobId: string) {
  try {
    sessionStorage.removeItem(unsavedKey(jobId));
  } catch {
    // Nothing to clear.
  }
}

/** Booking flow: try to save; on failure park the text for the clean's page. Never throws. */
export async function saveEntryNotesAfterBooking(jobId: string, notes: string): Promise<boolean> {
  const text = notes.trim();
  if (!text) return true;
  try {
    await saveEntryNotes(jobId, text);
    clearUnsavedEntry(jobId);
    return true;
  } catch {
    rememberUnsavedEntry(jobId, text);
    return false;
  }
}
