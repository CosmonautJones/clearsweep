"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { Check, UserRoundX, Users } from "lucide-react";
import { Button, ErrorNote, Spinner } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { opsRpc } from "@/components/ops/rpc";
import { parseVetting } from "@/lib/firstSteps";
import { activeJobsLabel, opsErrorMessage } from "@/lib/ops";
import { refusalOf } from "@/lib/refusals";
import { ClashingClean } from "@/components/ops/ClashingClean";
import { num, type AssignableCrew, type Job } from "@/lib/types";

/** Ids of cleaners without both checks, when the owner requires them. Empty on a database without vetting. */
function uncheckedCleaners(list: unknown): Set<string> {
  const d = (list ?? {}) as { require_vetting?: unknown; members?: unknown };
  if (d.require_vetting !== true || !Array.isArray(d.members)) return new Set();
  return new Set(
    (d.members as { id?: unknown; vetting?: unknown }[])
      .filter((m) => typeof m.id === "string" && parseVetting(m.vetting)?.cleared === false)
      .map((m) => m.id as string),
  );
}

/** `crew_busy(job)`: cleaner id → the clean they already hold in this arrival window. Empty on a database without it. */
function busyCleaners(list: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!Array.isArray(list)) return out;
  for (const b of list as { crew_id?: unknown; job_id?: unknown }[]) if (typeof b?.crew_id === "string" && typeof b.job_id === "string") out.set(b.crew_id, b.job_id);
  return out;
}

const first = (name?: string | null) => (name ?? "").split(" · ")[0].trim().split(/\s+/)[0] || "this cleaner";

/** Owner: pick who does a clean (`assign_job`), or send it back to the open list. */
export function AssignSheet({
  job,
  crewName,
  open,
  onClose,
  onDone,
}: {
  job: Job;
  crewName?: string;
  open: boolean;
  onClose: () => void;
  /** Called after the server accepted the change, with a sentence describing what happened. */
  onDone: (message: string) => void;
}) {
  const jobId = job.id;
  const [crew, setCrew] = useState<AssignableCrew[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [unassigning, setUnassigning] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Cleaners who can't be assigned while "require checks" is on (the server refuses them): marked, not hidden.
  const [unchecked, setUnchecked] = useState<Set<string>>(new Set());
  // 0.8.1: cleaners who already hold a clean in this arrival window (the server refuses them): marked and
  // not selectable, with a way to that other clean. `clash` is the same refusal coming back from a tap.
  const [busyWith, setBusyWith] = useState<Map<string, string>>(new Map());
  const [clash, setClash] = useState<{ crewId: string; otherJobId: string | null } | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    const [{ data, error: e }, checks, busy] = await Promise.all([
      opsRpc<AssignableCrew[]>("list_assignable_crew"),
      opsRpc<unknown>("list_crew"),
      opsRpc<unknown>("crew_busy", { p_job_id: jobId }),
    ]);
    setUnchecked(uncheckedCleaners(checks.data));
    setBusyWith(busyCleaners(busy.data));
    if (e) return setLoadError(opsErrorMessage(e));
    setCrew(
      (Array.isArray(data) ? data : [])
        .map((c) => ({ ...c, online: !!c.online, active_jobs: num(c.active_jobs) }))
        // Whoever is free and reachable first.
        .sort((a, b) => Number(b.online) - Number(a.online) || a.active_jobs - b.active_jobs || a.full_name.localeCompare(b.full_name)),
    );
  }, [jobId]);

  useEffect(() => {
    if (!open) return;
    setCrew(null);
    setPick(null);
    setUnassigning(false);
    setError(null);
    setClash(null);
    void load();
  }, [open, load]);

  const current = job.crew_id;
  const chosen = crew?.find((c) => c.id === pick) ?? null;
  const currentName = crew?.find((c) => c.id === current)?.full_name ?? crewName;

  const send = async (crewId: string | null, message: string) => {
    setBusy(true);
    setError(null);
    setClash(null);
    const { error: e } = await opsRpc("assign_job", { p_job_id: job.id, p_crew_id: crewId });
    setBusy(false);
    if (e) {
      const refusal = refusalOf(e);
      if (refusal?.kind === "overlap" && crewId) {
        // Remember it for the list too, so the same cleaner can't be tapped straight into the same refusal.
        setClash({ crewId, otherJobId: refusal.otherJobId });
        if (refusal.otherJobId) setBusyWith((m) => new Map(m).set(crewId, refusal.otherJobId as string));
        setPick(null);
        return setError(refusal.message);
      }
      return setError(opsErrorMessage(e));
    }
    onDone(message);
  };

  if (unassigning)
    return (
      <Sheet
        open={open}
        onClose={busy ? () => {} : onClose}
        title={`Unassign ${first(currentName)}?`}
        footer={
          <div className="flex gap-2">
            <Button variant="secondary" size="lg" className="shrink-0 px-5 max-[379px]:px-4" disabled={busy} onClick={() => setUnassigning(false)}>
              Back
            </Button>
            <Button variant="danger" size="lg" className="min-w-0 flex-1 px-4" loading={busy} onClick={() => send(null, "Unassigned — this clean is open for any cleaner to claim.")}>
              Unassign
            </Button>
          </div>
        }
      >
        <div className="space-y-3 text-[15px] text-ink-2">
          <p>
            This clean goes back to <b className="text-ink">open</b>, so any active cleaner can claim it, or you can assign someone
            else.
          </p>
          <p>{first(currentName)} is told it&apos;s no longer theirs. The customer&apos;s time and price don&apos;t change.</p>
          <ErrorNote>{error}</ErrorNote>
        </div>
      </Sheet>
    );

  return (
    <Sheet
      open={open}
      onClose={busy ? () => {} : onClose}
      title={current ? "Reassign this clean" : "Assign a cleaner"}
      footer={
        crew && crew.length > 0 ? (
          <Button
            size="lg"
            full
            loading={busy}
            disabled={!chosen || chosen.id === current}
            onClick={() => chosen && send(chosen.id, `${chosen.full_name.split(" · ")[0]} is now assigned and has been told.`)}
          >
            <span className="truncate">{chosen && chosen.id !== current ? `${current ? "Reassign to" : "Assign"} ${first(chosen.full_name)}` : "Choose a cleaner"}</span>
          </Button>
        ) : undefined
      }
    >
      <div className="space-y-3">
        {loadError ? (
          <div className="space-y-3 py-4">
            <ErrorNote>{loadError}</ErrorNote>
            <Button variant="secondary" full onClick={load}>
              Try again
            </Button>
          </div>
        ) : !crew ? (
          <div role="status" className="flex justify-center py-10">
            <span className="sr-only">Loading cleaners</span>
            <Spinner />
          </div>
        ) : crew.length === 0 ? (
          <div className="flex flex-col items-center gap-2 py-8 text-center">
            <Users className="h-9 w-9 text-ink-3" />
            <p className="font-bold">No active cleaners yet</p>
            <p className="max-w-xs text-sm text-ink-3">Invite a cleaner, or switch a paused one back on, and they&apos;ll show up here.</p>
            <Link href="/owner/crew" className="mt-2 inline-flex h-11 items-center rounded-full bg-brand px-5 font-semibold text-white">
              Go to Crew
            </Link>
          </div>
        ) : (
          <>
            <ul role="radiogroup" aria-label="Cleaners" className="space-y-2">
              {crew.map((c) => {
                const isCurrent = c.id === current;
                const on = pick === c.id;
                const taken = !isCurrent && busyWith.has(c.id);
                const needsChecks = !isCurrent && unchecked.has(c.id);
                return (
                  <li key={c.id}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={on}
                      disabled={busy || isCurrent || taken || needsChecks}
                      onClick={() => setPick(c.id)}
                      className={clsx(
                        "flex min-h-14 w-full items-center gap-3 rounded-2xl border-2 px-3 py-2.5 text-left transition active:scale-[0.99]",
                        on ? "border-brand bg-brand-soft" : "border-line bg-card",
                        (isCurrent || taken || needsChecks) && "bg-surface-2 opacity-80",
                      )}
                    >
                      <span
                        title={c.online ? "Online" : "Offline"}
                        className={clsx("h-2.5 w-2.5 shrink-0 rounded-full", c.online ? "bg-emerald-500" : "bg-zinc-300")}
                      />
                      <span className="min-w-0 flex-1">
                        <span className="block font-bold leading-snug [overflow-wrap:anywhere]">{c.full_name}</span>
                        <span className="block text-xs text-ink-3">
                          {c.online ? "Online" : "Offline"} · {activeJobsLabel(c.active_jobs)}
                        </span>
                        {taken && <span className="mt-0.5 block text-xs font-semibold text-amber-800">Already has a clean in this arrival window</span>}
                        {needsChecks && (
                          <span className="mt-0.5 block text-xs font-semibold text-amber-800">ID and background checks not on file yet</span>
                        )}
                      </span>
                      {isCurrent ? (
                        <span className="shrink-0 rounded-full bg-sky-100 px-2 py-0.5 text-[11px] font-bold text-sky-800">Assigned now</span>
                      ) : taken ? (
                        <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900">Busy then</span>
                      ) : needsChecks ? (
                        <span className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900">Needs checks</span>
                      ) : (
                        <span
                          aria-hidden
                          className={clsx(
                            "flex h-6 w-6 shrink-0 items-center justify-center rounded-full border-2",
                            on ? "border-brand bg-brand text-white" : "border-line bg-card",
                          )}
                        >
                          {on && <Check className="h-4 w-4" />}
                        </span>
                      )}
                    </button>
                  </li>
                );
              })}
            </ul>
            {current && chosen && chosen.id !== current && (
              <p className="text-sm text-ink-2">
                {first(currentName)} is told this clean is no longer theirs, and the customer hears about their new cleaner.
              </p>
            )}
            <ErrorNote>{error}</ErrorNote>
            {/* Which clean is in the way, after a refusal; before one, the way to a busy cleaner's other clean. */}
            {clash ? (
              <ClashingClean jobId={clash.otherJobId} who="owner" onNavigate={onClose} />
            ) : (
              busyWith.size > 0 &&
              crew.some((c) => c.id !== current && busyWith.has(c.id)) && (
                <div className="space-y-1.5">
                  <p className="text-xs text-ink-3">A cleaner can hold one clean per arrival window. To use someone who is busy then, reassign their other clean first:</p>
                  {crew
                    .filter((c) => c.id !== current && busyWith.has(c.id))
                    .slice(0, 3)
                    .map((c) => (
                      <Link
                        key={c.id}
                        href={`/owner/jobs?job=${busyWith.get(c.id)}`}
                        onClick={onClose}
                        className="flex min-h-11 items-center justify-between gap-2 rounded-xl bg-surface-2 px-3 text-sm font-semibold text-ink-2 hover:bg-line"
                      >
                        <span className="min-w-0 truncate">{first(c.full_name)}&apos;s other clean</span>
                        <span className="shrink-0 text-xs font-bold text-brand">Open</span>
                      </Link>
                    ))}
                </div>
              )
            )}
            {current && (
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setError(null);
                  setUnassigning(true);
                }}
                className="flex min-h-11 w-full items-center justify-center gap-2 rounded-full text-sm font-bold text-danger hover:bg-red-50"
              >
                <UserRoundX className="h-4 w-4" /> Unassign — send back to open
              </button>
            )}
          </>
        )}
      </div>
    </Sheet>
  );
}
