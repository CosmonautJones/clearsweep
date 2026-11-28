"use client";

import { useEffect, useState } from "react";
import { KeyRound, Lock, Pencil } from "lucide-react";
import { Button, Card, ErrorNote } from "@/components/ui";
import { ENTRY_NOTES_MAX, clearUnsavedEntry, loadEntryNotes, saveEntryNotes, takeUnsavedEntry } from "@/lib/jobAccess";
import type { JobStatus } from "@/lib/types";

/**
 * The customer's entry instructions for one clean (door code, lockbox, pets).
 * Editable until the crew starts (open / accepted); read-only afterwards.
 */
export function EntryNotesCard({ jobId, status }: { jobId: string; status: JobStatus }) {
  const editable = status === "open" || status === "accepted";
  const [loaded, setLoaded] = useState<{ jobId: string; notes: string | null; available: boolean } | null>(null);
  // Instructions typed while booking that didn't save: offered again here.
  const [unsaved, setUnsaved] = useState<string | null>(null);
  const [draft, setDraft] = useState<string | null>(null); // null = not editing
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const pending = takeUnsavedEntry(jobId);
    void loadEntryNotes(jobId).then((r) => {
      if (!alive) return;
      setLoaded({ jobId, ...r });
      if (pending && !r.notes) {
        setUnsaved(pending);
        setDraft(pending);
      } else if (pending) {
        clearUnsavedEntry(jobId);
      }
    });
    return () => {
      alive = false;
    };
  }, [jobId]);

  if (!loaded || loaded.jobId !== jobId) return null;
  const notes = loaded.notes;
  const editing = draft !== null && (editable || !!unsaved);
  // Nothing to show: no instructions and no way (or no place) to add them.
  if (!notes && !unsaved && (!editable || !loaded.available)) return null;

  const save = async () => {
    if (draft === null) return;
    setSaving(true);
    setError(null);
    try {
      const text = draft.trim();
      await saveEntryNotes(jobId, text);
      clearUnsavedEntry(jobId);
      setLoaded({ jobId, notes: text || null, available: true });
      setUnsaved(null);
      setDraft(null);
    } catch {
      setError("Couldn't save entry instructions. Check your connection and try again.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="space-y-2.5 p-4">
      <div className="flex items-start gap-3">
        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
          <KeyRound className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="font-extrabold">Entry instructions</h2>
          <p className="flex items-start gap-1 text-xs text-ink-3">
            <Lock className="mt-px h-3 w-3 shrink-0" aria-hidden /> Only you and your assigned cleaner can see this
          </p>
        </div>
        {editable && !editing && notes && (
          <button
            type="button"
            onClick={() => {
              setError(null);
              setDraft(notes);
            }}
            className="flex h-11 shrink-0 items-center gap-1 rounded-full px-3 text-xs font-bold text-brand hover:bg-brand-soft"
          >
            <Pencil className="h-3.5 w-3.5" /> Edit
          </button>
        )}
      </div>

      {unsaved && (
        <p role="alert" className="rounded-xl bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
          Couldn&apos;t save entry instructions — add them from your clean&apos;s page. Your clean is booked; tap Save to try
          again.
        </p>
      )}

      {editing ? (
        <div className="space-y-2">
          <textarea
            value={draft ?? ""}
            onChange={(e) => setDraft(e.target.value.slice(0, ENTRY_NOTES_MAX))}
            aria-label="Entry instructions"
            placeholder="Door code, lockbox, where to park, pets…"
            rows={4}
            maxLength={ENTRY_NOTES_MAX}
            autoComplete="off"
            disabled={saving}
            className="w-full resize-none rounded-2xl border border-line bg-white px-3 py-2.5 text-sm outline-none focus:border-brand"
          />
          <ErrorNote>{error}</ErrorNote>
          <div className="flex items-center gap-2">
            <p className="min-w-0 flex-1 text-xs tabular-nums text-ink-3">
              {(draft ?? "").length}/{ENTRY_NOTES_MAX}
              {notes && !(draft ?? "").trim() ? " · saving empty removes them" : ""}
            </p>
            {!unsaved && (
              <Button variant="secondary" size="sm" disabled={saving} onClick={() => { setDraft(null); setError(null); }}>
                Cancel
              </Button>
            )}
            <Button size="sm" loading={saving} disabled={!notes && !(draft ?? "").trim()} onClick={save}>
              Save
            </Button>
          </div>
        </div>
      ) : notes ? (
        <p className="whitespace-pre-wrap break-words rounded-xl bg-surface px-3 py-2.5 text-sm text-ink">{notes}</p>
      ) : (
        <Button variant="secondary" size="sm" full onClick={() => { setError(null); setDraft(""); }}>
          Add door code, lockbox or pet details
        </Button>
      )}
      {!editable && notes && <p className="text-xs text-ink-3">Your cleaner has started, so these can no longer be changed here.</p>}
    </Card>
  );
}
