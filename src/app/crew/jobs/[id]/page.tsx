"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import clsx from "clsx";
import { AlertTriangle, ArrowLeft, Ban, ClipboardCheck, Hourglass, PlayCircle, ScanSearch, SearchX, Send, Undo2, Wand2 } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card, EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { PhotoLightbox, type LightboxItem } from "@/components/ui/Lightbox";
import { Sheet } from "@/components/ui/Sheet";
import { StagedPhoto } from "@/components/ui/Stage";
import { ChatButton } from "@/components/chat/ChatDrawer";
import { ScopeAdjustmentButton } from "@/components/scope/Scope";
import { ActiveJobHeader } from "@/components/crew/ActiveJobHeader";
import { EntryNotes } from "@/components/crew/EntryNotes";
import { OnMyWay } from "@/components/crew/OnMyWay";
import { RoomTaskCard, type RoomPatch } from "@/components/crew/RoomTaskCard";
import { CompletedPayout, PendingReviewCard, SubmitSheet, type PayoutData } from "@/components/crew/PayoutSummary";
import { BottomBar, BottomBarSpacer, Toast } from "@/components/crew/CrewUI";
import {
  SUBMITTABLE_STATUSES,
  WORKING_STATUSES,
  checkpointsDone,
  cleanShareOf,
  fetchNames,
  minsBetween,
  normalizeJob,
  normalizeRoom,
  payoutOf,
  travelShareOf,
} from "@/components/crew/crewData";
import { fastVerifyAll, startJob as rpcStartJob, submitJob } from "@/components/crew/crewActions";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { duration, errMsg, money, windowLabel } from "@/lib/format";
import { missingPhotos, photoHint } from "@/lib/refusals";
import { canHandBack } from "@/lib/ops";
import { ConfirmSheet, Consequence } from "@/components/ops/ConfirmSheet";
import { opsRpc } from "@/components/ops/rpc";
import type { Job, JobPhoto, JobRoom, JobStatus, ScopeAdjustment } from "@/lib/types";
import { num } from "@/lib/types";
import { IS_DEMO } from "@/lib/mode";

type RtTable = Parameters<typeof useRealtime>[0][number]["table"];
// job_photos is in the realtime publication; cast in case the shared Table union hasn't caught up.
const JOB_PHOTOS = "job_photos" as string as RtTable;

export default function CrewJobPage() {
  const { id } = useParams<{ id: string }>();
  const { session } = useAuth();
  const uid = session?.user.id;
  const router = useRouter();
  const [handBackOpen, setHandBackOpen] = useState(false);
  const [lockoutOpen, setLockoutOpen] = useState(false);
  const [lockoutNote, setLockoutNote] = useState("");
  const [lockoutBusy, setLockoutBusy] = useState(false);
  const [lockoutErr, setLockoutErr] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ items: LightboxItem[]; index: number } | null>(null);

  const [job, setJob] = useState<Job | null | undefined>(undefined);
  const [rooms, setRooms] = useState<JobRoom[]>([]);
  const [photos, setPhotos] = useState<Record<string, JobPhoto[]>>({});
  const [customerName, setCustomerName] = useState("Customer");
  const [pendingAdj, setPendingAdj] = useState<ScopeAdjustment | null>(null);
  const [openId, setOpenId] = useState<string | null | undefined>(undefined);
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<{ data: PayoutData; autoApproveAt: string | null; touchUp: boolean } | null>(null);
  const [verifying, setVerifying] = useState<{ done: number; total: number } | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: "info" | "error" | "success" } | null>(null);
  const clearToast = useCallback(() => setToast(null), []);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    if (!id) return;
    const seq = ++loadSeq.current;
    const sb = supabase();
    const [jobRes, roomRes, adjRes, photoRes] = await Promise.all([
      sb.from("jobs").select("*").eq("id", id).maybeSingle(),
      sb.from("job_rooms").select("*").eq("job_id", id).order("sort_order", { ascending: true }),
      sb
        .from("scope_adjustments")
        .select("*")
        .eq("job_id", id)
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(1),
      sb.from("job_photos").select("*").eq("job_id", id).order("created_at", { ascending: true }),
    ]);
    if (seq !== loadSeq.current) return;
    if (jobRes.error) return; // transient network error: keep showing what we have
    if (!jobRes.data) {
      setJob(null);
      return;
    }
    const j = normalizeJob(jobRes.data as Job);
    const names = await fetchNames([j.customer_id]).catch(() => ({}) as Record<string, string>);
    if (seq !== loadSeq.current) return;
    setJob(j);
    if (!roomRes.error) {
      setRooms(((roomRes.data ?? []) as JobRoom[]).map(normalizeRoom).sort((a, b) => a.sort_order - b.sort_order));
    }
    if (!adjRes.error) setPendingAdj(((adjRes.data ?? []) as ScopeAdjustment[])[0] ?? null);
    if (!photoRes.error) {
      const m: Record<string, JobPhoto[]> = {};
      for (const p of (photoRes.data ?? []) as JobPhoto[]) (m[p.room_id] ??= []).push(p);
      setPhotos(m);
    }
    if (names[j.customer_id]) setCustomerName(names[j.customer_id]);
  }, [id]);

  useEffect(() => {
    load();
  }, [load]);

  // Debounced live refresh (several room events can land at once).
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleLoad = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(load, 150);
  }, [load]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  useRealtime(
    [
      { table: "jobs", filter: `id=eq.${id}` },
      { table: "job_rooms", filter: `job_id=eq.${id}` },
      { table: JOB_PHOTOS, filter: `job_id=eq.${id}` },
      { table: "scope_adjustments", filter: `job_id=eq.${id}` },
    ],
    scheduleLoad,
    [id, scheduleLoad],
  );

  // Refetch when the tab comes back (phones suspend websockets).
  useEffect(() => {
    const onVis = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, [load]);

  const status = job?.status;
  const pending = status === "scope_adjustment_pending";
  // While a scope change is pending, show the stage the job was in before the request.
  const stage: JobStatus | undefined = pending ? ((pendingAdj?.prev_status as JobStatus) ?? "in_progress") : status;
  const touchUp = stage === "touch_up";
  const working = stage === "in_progress" || stage === "touch_up";

  // Touch-up: customer-flagged rooms first.
  const ordered = useMemo(
    () => (touchUp ? [...rooms].sort((a, b) => Number(b.flagged) - Number(a.flagged) || a.sort_order - b.sort_order) : rooms),
    [rooms, touchUp],
  );

  const patchRoom = useCallback(
    (roomId: string, patch: RoomPatch) => {
      setRooms((rs) => rs.map((r) => (r.id === roomId ? { ...r, ...patch } : r)));
      // Finished a room → auto-advance to the next unfinished one (top to bottom).
      if (patch.is_completed) setOpenId(ordered.find((r) => r.id !== roomId && !r.is_completed)?.id ?? null);
    },
    [ordered],
  );

  if (job === undefined) return <PageLoader />;

  if (job === null) {
    return (
      <EmptyState
        icon={<SearchX className="h-10 w-10" />}
        title="Job not found"
        body="It may have been removed, or it belongs to another crew."
        action={
          <Link href="/crew/jobs" className="text-sm font-bold text-brand">
            Back to My Jobs
          </Link>
        }
      />
    );
  }

  if (job.crew_id !== uid) {
    const open = job.status === "open" && !job.crew_id;
    return (
      <EmptyState
        icon={<SearchX className="h-10 w-10" />}
        title={open ? "This job isn't yours yet" : "Not your job"}
        body={open ? "Accept it from the radar to start working it." : "Another crew is assigned to this job."}
        action={
          <Link href="/crew" className="text-sm font-bold text-brand">
            Go to Radar
          </Link>
        }
      />
    );
  }

  const canUpload = WORKING_STATUSES.includes(job.status);
  const doneRooms = rooms.filter((r) => r.is_completed).length;
  const cpTotal = rooms.reduce((s, r) => s + r.checkpoints.length, 0);
  const cpDone = rooms.reduce((s, r) => s + checkpointsDone(r.checkpoints), 0);
  // 0.8.1: a first submit needs a Before and an After photo in every room (a touch-up only the After).
  const { before: missingBefore, after: missingAfter } = missingPhotos(rooms, (roomId) => (photos[roomId] ?? []).some((p) => p.stage === "before"), job.status);
  const flaggedOpen = touchUp ? rooms.filter((r) => r.flagged && !r.is_completed) : [];
  const canSubmit =
    SUBMITTABLE_STATUSES.includes(job.status) &&
    rooms.length > 0 &&
    missingAfter.length === 0 &&
    missingBefore.length === 0 &&
    flaggedOpen.length === 0;
  const submitHints: string[] = pending
    ? ["Waiting for the customer to answer your scope change."]
    : missingBefore.length || missingAfter.length
      ? ([photoHint("Before", missingBefore), photoHint("After", missingAfter)].filter(Boolean) as string[])
      : flaggedOpen.length
        ? [`Re-shoot & complete flagged room${flaggedOpen.length === 1 ? "" : "s"}: ${flaggedOpen.map((r) => r.room_name).join(", ")}`]
        : [];

  const firstOpen = (touchUp ? flaggedOpen[0] : undefined) ?? ordered.find((r) => !r.is_completed);
  const effectiveOpen = openId === undefined ? (firstOpen?.id ?? null) : openId;

  const travel = travelShareOf(job);
  const payoutData = (mins: number | null): PayoutData => ({
    payout: payoutOf(job),
    clean: cleanShareOf(job),
    travel,
    tip: num(job.tip_amount),
    mins,
  });

  const run = async (fn: () => Promise<void>) => {
    setActing(true);
    setActionError(null);
    try {
      await fn();
    } catch (e) {
      setActionError(errMsg(e));
    } finally {
      setActing(false);
    }
  };

  const startJob = () =>
    run(async () => {
      await rpcStartJob(job.id);
      setJob({ ...job, status: "in_progress", started_at: new Date().toISOString() });
      setOpenId(undefined);
      await load();
    });

  const submit = () =>
    run(async () => {
      const wasTouchUp = job.status === "touch_up";
      const s = await submitJob(job.id);
      const payout = s.payout || payoutOf(job);
      setSubmitted({
        data: {
          payout,
          travel,
          clean: Math.max(0, Math.round((payout - travel) * 100) / 100),
          mins: s.duration_mins || minsBetween(job.started_at, new Date().toISOString()),
        },
        autoApproveAt: s.auto_approve_at || job.auto_approve_at,
        touchUp: s.touch_up || wasTouchUp,
      });
      await load();
    });

  const fastVerify = async () => {
    setActionError(null);
    setVerifying({ done: 0, total: rooms.length });
    try {
      const n = await fastVerifyAll(rooms, { touchUp, onProgress: (done, total) => setVerifying({ done, total }) });
      await load();
      setOpenId(null);
      setToast({ msg: n ? `Demo: ${n} room${n === 1 ? "" : "s"} photo-verified` : "Every room is already verified", tone: "success" });
    } catch (e) {
      setActionError(errMsg(e));
      load();
    } finally {
      setVerifying(null);
    }
  };

  const openPhoto = (src: string | null | undefined, alt: string, stage: "customer" | "before" | "after") => {
    if (!src) return;
    setLightbox({ items: [{ src, alt, stage, caption: alt }], index: 0 });
  };

  const gallery = (
    <div className="space-y-3">
      {rooms.map((r) => (
        <Card key={r.id} className="p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="font-bold">{r.room_name}</span>
            {r.checkpoints.length > 0 && (
              <span className="text-xs font-semibold text-ink-3">
                {checkpointsDone(r.checkpoints)}/{r.checkpoints.length} checks
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2">
            <StagedPhoto
              src={r.crew_before_photo_url}
              stage="before"
              alt={`${r.room_name} before`}
              onClick={r.crew_before_photo_url ? () => openPhoto(r.crew_before_photo_url, `${r.room_name} · Before`, "before") : undefined}
            />
            <StagedPhoto
              src={r.crew_after_photo_url}
              stage="after"
              alt={`${r.room_name} after`}
              onClick={r.crew_after_photo_url ? () => openPhoto(r.crew_after_photo_url, `${r.room_name} · After`, "after") : undefined}
            />
          </div>
          {r.flagged && r.flag_note && <p className="mt-2 text-xs text-orange-800">Customer note: “{r.flag_note}”</p>}
        </Card>
      ))}
    </div>
  );

  const hasBar = stage === "accepted" || working;
  const showChat = job.status !== "completed" && job.status !== "cancelled";

  const reportLockout = async (e: React.FormEvent) => {
    e.preventDefault();
    setLockoutBusy(true);
    setLockoutErr(null);
    const { error: le } = await supabase().rpc("crew_report_lockout", {
      p_job_id: job.id,
      p_note: lockoutNote.trim() || null,
    });
    setLockoutBusy(false);
    if (le) return setLockoutErr(errMsg(le));
    setLockoutOpen(false);
    setLockoutNote("");
    setToast({ msg: "Customer and BrightClean have been notified that you can't get in.", tone: "info" });
  };

  return (
    <div>
      <Link href="/crew/jobs" className="mb-2 inline-flex min-h-11 items-center gap-1 text-sm font-semibold text-ink-3 hover:text-ink">
        <ArrowLeft className="h-4 w-4" /> My Jobs
      </Link>

      <ActiveJobHeader job={job} customerName={customerName} roomCount={rooms.length} />
      <EntryNotes jobId={job.id} status={job.status} />

      {pending && (
        <div className="mt-3 flex gap-3 rounded-2xl border border-orange-200 bg-orange-50 px-4 py-3 text-orange-900">
          <Hourglass className="mt-0.5 h-5 w-5 shrink-0 animate-pulse" />
          <div className="text-sm">
            <p className="font-bold">Waiting for customer to approve scope change</p>
            {pendingAdj && (
              <p className="mt-0.5">
                New total {money(num(pendingAdj.proposed_price))} · {duration(num(pendingAdj.proposed_duration_mins))}
                {pendingAdj.reason ? ` — “${pendingAdj.reason}”` : ""}
              </p>
            )}
            <p className="mt-0.5 text-orange-800/80">You can keep uploading room photos meanwhile.</p>
          </div>
        </div>
      )}

      {touchUp && (
        <div className="mt-3 flex gap-3 rounded-2xl bg-orange-500 px-4 py-3 text-white shadow-card">
          <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0" />
          <div className="text-sm">
            <p className="font-extrabold">Touch-up requested</p>
            <p className="mt-0.5 text-white/90">
              The customer flagged {rooms.filter((r) => r.flagged).length} room{rooms.filter((r) => r.flagged).length === 1 ? "" : "s"} in the
              walk-through. Fix them, re-shoot the After photos, then submit again.
            </p>
          </div>
        </div>
      )}

      {/* ACCEPTED: pre-start scope check */}
      {stage === "accepted" && (
        <>
          <OnMyWay job={job} customerName={customerName} onSent={() => void load()} />
          <SectionTitle>Pre-start scope check</SectionTitle>
          <Card className="p-4">
            <div className="flex gap-3">
              <ScanSearch className="h-6 w-6 shrink-0 text-brand" />
              <p className="text-sm text-ink-2">
                Walk each room and compare it to the customer&apos;s photos. If conditions exceed what was booked, request a scope
                adjustment <span className="font-semibold">before</span> you start.
              </p>
            </div>
            <ScopeAdjustmentButton job={job} className="mt-3 w-full" />
          </Card>
          <div className="mt-3 space-y-3">
            {rooms.map((r, i) => {
              const guided = (photos[r.id] ?? []).filter((p) => p.stage === "customer");
              return (
                <Card key={r.id} className="p-2.5">
                  <div className="mb-2 px-1 font-bold">
                    {i + 1}. {r.room_name}
                  </div>
                  <StagedPhoto
                    src={r.customer_photo_url}
                    stage="customer"
                    alt={r.room_name}
                    onClick={r.customer_photo_url ? () => openPhoto(r.customer_photo_url, `${r.room_name} · Customer`, "customer") : undefined}
                  />
                  <p className={clsx("mt-2 px-1 text-sm", r.customer_note ? "text-ink-2" : "text-ink-3")}>
                    {r.customer_note ? `“${r.customer_note}”` : "No notes for this room."}
                  </p>
                  {guided.length > 0 && (
                    <div className="mt-2 flex gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none]">
                      {guided.map((p) => (
                        <div key={p.id} className="w-24 shrink-0">
                          <StagedPhoto src={p.url} stage="customer" alt={p.checkpoint ?? "Detail"} className="rounded-lg" />
                          <div className="mt-0.5 truncate text-[10px] font-semibold text-ink-3">{p.checkpoint ?? "Detail"}</div>
                        </div>
                      ))}
                    </div>
                  )}
                  {r.checkpoints.length > 0 && (
                    <p className="mt-1.5 px-1 text-xs text-ink-3">Checklist: {r.checkpoints.map((c) => c.label).join(" · ")}</p>
                  )}
                </Card>
              );
            })}
          </div>
        </>
      )}

      {canHandBack(job, uid) && (
        <Card className="mt-3 space-y-2.5 p-4">
          <p className="font-bold">Need help or can&apos;t make it?</p>
          <p className="text-sm text-ink-2">
            If you&apos;re at the home and can&apos;t get in, alert the customer and BrightClean. Otherwise hand it back early.
          </p>
          <div className="flex flex-col gap-2 sm:flex-row">
            <Button variant="secondary" full onClick={() => { setLockoutErr(null); setLockoutOpen(true); }}>
              <AlertTriangle className="h-4 w-4 text-amber-600" /> Can&apos;t access home
            </Button>
            <Button variant="secondary" full onClick={() => setHandBackOpen(true)}>
              <Undo2 className="h-4 w-4" /> Hand back this clean
            </Button>
          </div>
        </Card>
      )}
      <Sheet open={lockoutOpen} onClose={() => setLockoutOpen(false)} title="Can't access home?">
        <form onSubmit={reportLockout} className="space-y-3">
          <p className="text-sm text-ink-2">
            This alerts both the customer and BrightClean immediately so they can send a gate code, unlock the door, or record a no-show.
          </p>
          <textarea
            rows={3}
            maxLength={500}
            value={lockoutNote}
            onChange={(e) => setLockoutNote(e.target.value)}
            placeholder="e.g. Knocked and rang doorbell twice; lockbox code didn't open."
            aria-label="Lockout details"
            className="w-full rounded-xl border border-line bg-surface-2 p-3 text-sm"
          />
          <ErrorNote>{lockoutErr}</ErrorNote>
          <div className="flex gap-2">
            <Button type="button" variant="secondary" full onClick={() => setLockoutOpen(false)}>Cancel</Button>
            <Button type="submit" full loading={lockoutBusy}>Send lockout alert</Button>
          </div>
        </form>
      </Sheet>
      <PhotoLightbox
        items={lightbox?.items ?? []}
        index={lightbox?.index ?? null}
        onClose={() => setLightbox(null)}
        onChange={(idx) => setLightbox((prev) => (prev ? { ...prev, index: idx } : null))}
      />
      <ConfirmSheet
        open={handBackOpen}
        onClose={() => setHandBackOpen(false)}
        title="Hand back this clean?"
        confirmLabel="Yes, hand it back"
        cancelLabel="Keep it"
        danger
        run={async () => (await opsRpc("release_job", { p_job_id: job.id })).error}
        onDone={() => router.replace("/crew")}
      >
        <p>
          You&apos;ll be taken off <b className="text-ink">{customerName}</b>&apos;s clean on{" "}
          <b className="text-ink">{windowLabel(job.scheduled_window, job.scheduled_end)}</b>.
        </p>
        <ul className="space-y-1.5">
          <Consequence>It goes back to the open list for any cleaner to claim.</Consequence>
          <Consequence>The owner is told you handed it back.</Consequence>
          <Consequence>You won&apos;t be paid for it unless you claim it again.</Consequence>
        </ul>
      </ConfirmSheet>

      {/* IN PROGRESS / TOUCH-UP: top-to-bottom room checklist */}
      {working && (
        <>
          <SectionTitle>{touchUp ? "Touch-up checklist" : "Room checklist"}</SectionTitle>
          <Card className="mb-3 p-4">
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-lg font-extrabold">
                {doneRooms} of {rooms.length} rooms
              </span>
              {cpTotal > 0 && (
                <span className="text-sm font-bold text-ink-3">
                  {cpDone}/{cpTotal} checkpoints
                </span>
              )}
            </div>
            <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-surface-2">
              <div
                className="h-full rounded-full bg-brand transition-all duration-500"
                style={{ width: `${rooms.length ? (doneRooms / rooms.length) * 100 : 0}%` }}
              />
            </div>
            <p className="mt-2 text-xs text-ink-3">Work top to bottom. Tap a room for its checklist and photos.</p>
          </Card>
          <div className="space-y-3">
            {ordered.map((r) => (
              <RoomTaskCard
                key={r.id}
                room={r}
                index={rooms.indexOf(r)}
                open={effectiveOpen === r.id}
                onToggle={() => setOpenId(effectiveOpen === r.id ? null : r.id)}
                editable={canUpload && !verifying}
                touchUp={touchUp}
                photos={photos[r.id] ?? []}
                onChanged={patchRoom}
                onPhotoAdded={scheduleLoad}
              />
            ))}
          </div>
          {!pending && (
            <Card className="mt-3 space-y-2 p-4">
              <p className="text-sm text-ink-2">Conditions worse than the photos?</p>
              <ScopeAdjustmentButton job={job} />
            </Card>
          )}
        </>
      )}

      {/* PENDING REVIEW */}
      {job.status === "pending_review" && (
        <>
          <SectionTitle>Digital walk-through</SectionTitle>
          <PendingReviewCard autoApproveAt={job.auto_approve_at} payout={payoutData(minsBetween(job.started_at, job.submitted_at))} />
          <SectionTitle>Your before &amp; after</SectionTitle>
          {gallery}
        </>
      )}

      {/* COMPLETED */}
      {job.status === "completed" && (
        <>
          <SectionTitle>Payout summary</SectionTitle>
          <CompletedPayout
            baseline={job.booking_type === "baseline_deep"}
            data={payoutData(minsBetween(job.started_at, job.submitted_at ?? job.completed_at))}
          />
          <SectionTitle>Before &amp; after</SectionTitle>
          {gallery}
        </>
      )}

      {/* CANCELLED */}
      {job.status === "cancelled" && (
        <Card className="mt-3 flex gap-3 p-4">
          <Ban className="h-6 w-6 shrink-0 text-ink-3" />
          <div className="text-sm">
            <p className="font-bold">This job was cancelled</p>
            <p className="mt-0.5 text-ink-3">
              {job.cancel_reason ? `Reason: “${job.cancel_reason}”. ` : ""}No action needed — it no longer counts toward your schedule.
            </p>
            <Link href="/crew" className="mt-2 inline-block font-bold text-brand">
              Find another job
            </Link>
          </div>
        </Card>
      )}

      {/* Floating chat only when there's no sticky action bar; with a bar, chat sits inside it (never over content). */}
      {showChat && !hasBar && <ChatButton jobId={job.id} otherPartyName={customerName} />}
      {showChat && !hasBar && <div aria-hidden className="h-16" />}

      {/* Sticky primary action */}
      {hasBar && <BottomBarSpacer />}
      {working && <div aria-hidden className="h-8" />}

      {stage === "accepted" && (
        <BottomBar className="py-2.5">
          <ErrorNote>{actionError}</ErrorNote>
          <div className={clsx("flex items-center gap-2", actionError && "mt-2")}>
            <Button size="lg" full loading={acting} disabled={pending} onClick={startJob} className="min-w-0 flex-1">
              <PlayCircle className="h-5 w-5" /> Start cleaning
            </Button>
            {showChat && <ChatButton inline jobId={job.id} otherPartyName={customerName} />}
          </div>
          {pending && <p className="mt-1.5 text-center text-xs text-ink-3">Waiting for the customer to answer your scope change.</p>}
        </BottomBar>
      )}

      {working && (
        <BottomBar className="py-2.5">
          <ErrorNote>{actionError}</ErrorNote>
          <div className={clsx("mb-2 flex items-center justify-between gap-2 text-xs font-bold", actionError && "mt-2")}>
            <span className="flex min-w-0 items-center gap-1 text-ink-2">
              <ClipboardCheck className="h-4 w-4 shrink-0 text-ink-3" />
              <span className="truncate">
                {doneRooms}/{rooms.length} rooms{cpTotal > 0 ? ` · ${cpDone}/${cpTotal} checks` : ""}
              </span>
            </span>
            {canUpload && IS_DEMO && (
              <button
                type="button"
                onClick={fastVerify}
                disabled={!!verifying || acting}
                className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-dashed border-brand/60 px-2.5 py-1 font-extrabold text-brand disabled:opacity-60"
                title="Demo shortcut: fills demo photos, ticks every checkpoint and completes each room"
              >
                <Wand2 className="h-3.5 w-3.5" />
                {verifying ? (
                  `Verifying ${verifying.done}/${verifying.total}…`
                ) : (
                  <>
                    Fast-Verify<span className="max-[379px]:hidden"> (demo)</span>
                  </>
                )}
              </button>
            )}
          </div>
          <div className="flex items-center gap-2">
            <Button
              loading={acting}
              disabled={!canSubmit || !!verifying}
              onClick={submit}
              className={clsx("min-w-0 flex-1 whitespace-nowrap text-base", canSubmit && "shadow-lg shadow-brand/25")}
            >
              <Send className="h-5 w-5 shrink-0" />
              <span>
                {touchUp ? "Resubmit" : "Submit"}
                <span className="max-[359px]:hidden"> for walk-through</span>
              </span>
            </Button>
            {showChat && <ChatButton inline jobId={job.id} otherPartyName={customerName} />}
          </div>
          {submitHints.length > 0 && (
            <div className="mt-1.5 space-y-0.5">
              {submitHints.map((h) => (
                <p key={h} title={h} className="truncate text-center text-xs text-ink-3">
                  {h}
                </p>
              ))}
            </div>
          )}
        </BottomBar>
      )}

      <SubmitSheet
        data={submitted?.data ?? null}
        autoApproveAt={submitted?.autoApproveAt ?? null}
        touchUp={!!submitted?.touchUp}
        onClose={() => setSubmitted(null)}
      />
      <Toast message={toast?.msg ?? null} tone={toast?.tone} onDone={clearToast} />
    </div>
  );
}
