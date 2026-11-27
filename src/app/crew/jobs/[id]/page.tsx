"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import clsx from "clsx";
import { ArrowLeft, Clock, ExternalLink, Hourglass, MapPin, PlayCircle, ScanSearch, SearchX, StickyNote } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card, EmptyState, ErrorNote, PageLoader, Photo, Pill, SectionTitle, StatusBadge } from "@/components/ui";
import { ChatButton } from "@/components/chat/ChatDrawer";
import { ScopeAdjustmentButton } from "@/components/scope/Scope";
import { RoomTaskCard } from "@/components/crew/RoomTaskCard";
import { CompletionSheet, PayoutBreakdown, type PayoutData } from "@/components/crew/PayoutSummary";
import { BottomBar, BottomBarSpacer, Stat } from "@/components/crew/CrewUI";
import { fetchNames, mapsUrl, minsBetween, normalizeJob, payoutOf, rewardLine } from "@/components/crew/crewData";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { BOOKING_LABEL, TIER_LABEL, duration, errMsg, money, windowLabel } from "@/lib/format";
import type { CompletionSummary, Job, JobRoom, JobStatus, ScopeAdjustment } from "@/lib/types";
import { num } from "@/lib/types";

export default function CrewJobPage() {
  const { id } = useParams<{ id: string }>();
  const { session } = useAuth();
  const uid = session?.user.id;

  const [job, setJob] = useState<Job | null | undefined>(undefined);
  const [rooms, setRooms] = useState<JobRoom[]>([]);
  const [customerName, setCustomerName] = useState("Customer");
  const [pendingAdj, setPendingAdj] = useState<ScopeAdjustment | null>(null);
  const [openId, setOpenId] = useState<string | null | undefined>(undefined);
  const [acting, setActing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [summary, setSummary] = useState<PayoutData | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    if (!id) return;
    const seq = ++loadSeq.current;
    const sb = supabase();
    const [jobRes, roomRes, adjRes] = await Promise.all([
      sb.from("jobs").select("*").eq("id", id).maybeSingle(),
      sb.from("job_rooms").select("*").eq("job_id", id).order("sort_order", { ascending: true }),
      sb
        .from("scope_adjustments")
        .select("*")
        .eq("job_id", id)
        .eq("status", "pending")
        .order("created_at", { ascending: false })
        .limit(1),
    ]);
    if (seq !== loadSeq.current) return;
    if (jobRes.error) return; // transient network error: keep showing what we have
    if (!jobRes.data) {
      setJob(null);
      return;
    }
    const j = normalizeJob(jobRes.data as Job);
    const names = await fetchNames([j.customer_id]);
    if (seq !== loadSeq.current) return;
    setJob(j);
    setRooms(((roomRes.data ?? []) as JobRoom[]).slice().sort((a, b) => a.sort_order - b.sort_order));
    setPendingAdj(((adjRes.data ?? []) as ScopeAdjustment[])[0] ?? null);
    setCustomerName(names[j.customer_id] ?? "Customer");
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
      { table: "scope_adjustments", filter: `job_id=eq.${id}` },
    ],
    scheduleLoad,
    [id, scheduleLoad],
  );

  const patchRoom = useCallback(
    (roomId: string, patch: Partial<JobRoom>) => {
      setRooms((rs) => rs.map((r) => (r.id === roomId ? { ...r, ...patch } : r)));
      // Finished a room → auto-advance to the next unfinished one (top to bottom).
      if (patch.is_completed) setOpenId(rooms.find((r) => r.id !== roomId && !r.is_completed)?.id ?? null);
    },
    [rooms],
  );

  const doneCount = rooms.filter((r) => r.is_completed).length;
  const missingAfter = useMemo(() => rooms.filter((r) => !r.crew_after_photo_url), [rooms]);
  const firstIncomplete = rooms.find((r) => !r.is_completed);
  const effectiveOpen = openId === undefined ? (firstIncomplete?.id ?? null) : openId;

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

  const pending = job.status === "scope_adjustment_pending";
  // While a scope change is pending, show the stage the job was in before the request.
  const stage: JobStatus = pending ? ((pendingAdj?.prev_status as JobStatus) ?? "in_progress") : job.status;
  const working = stage === "in_progress";
  const canUpload = job.status === "in_progress" || pending;
  const canComplete = job.status === "in_progress" && rooms.length > 0 && missingAfter.length === 0;
  const completeHint = pending
    ? "Waiting for the customer to answer your scope change."
    : missingAfter.length
      ? `Add After photo${missingAfter.length === 1 ? "" : "s"}: ${missingAfter.map((r) => r.room_name).join(", ")}`
      : null;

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
      const { error } = await supabase().rpc("start_job", { p_job_id: job.id });
      if (error) throw error;
      setJob({ ...job, status: "in_progress", started_at: new Date().toISOString() });
      setOpenId(undefined);
      await load();
    });

  const completeJob = () =>
    run(async () => {
      const { data, error } = await supabase().rpc("complete_job", { p_job_id: job.id });
      if (error) throw error;
      const s = (data ?? {}) as Partial<CompletionSummary>;
      setSummary({
        payout: num(s.payout ?? job.crew_payout),
        price: num(s.price ?? job.estimated_price),
        mins: s.duration_mins == null ? null : num(s.duration_mins),
        reward: rewardLine(job, num(s.credit_awarded), !!s.baseline_locked),
        baselineLocked: !!s.baseline_locked,
      });
      await load();
    });

  const completedData: PayoutData | null =
    job.status === "completed"
      ? {
          payout: payoutOf(job),
          price: job.estimated_price,
          mins: minsBetween(job.started_at, job.completed_at),
          reward: rewardLine(job),
          baselineLocked: job.booking_type === "subscription_deep_baseline",
        }
      : null;

  return (
    <div>
      <Link href="/crew/jobs" className="mb-2 inline-flex items-center gap-1 text-sm font-semibold text-ink-3">
        <ArrowLeft className="h-4 w-4" /> My Jobs
      </Link>

      {/* Header */}
      <Card className="p-4">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <StatusBadge status={job.status} />
            <h1 className="mt-2 truncate text-xl font-extrabold">{customerName}</h1>
          </div>
          <div className="text-right">
            <div className="text-3xl font-black leading-none tracking-tight text-brand">{money(payoutOf(job))}</div>
            <div className="mt-1 text-xs text-ink-3">payout · job {money(job.estimated_price)}</div>
          </div>
        </div>

        <a
          href={mapsUrl(job.address)}
          target="_blank"
          rel="noopener noreferrer"
          className="mt-3 flex items-center gap-2 rounded-xl bg-surface px-3 py-2.5 text-sm font-semibold active:bg-surface-2"
        >
          <MapPin className="h-4 w-4 shrink-0 text-brand" />
          <span className="min-w-0 flex-1 truncate">{job.address}</span>
          <span className="flex shrink-0 items-center gap-1 text-xs font-bold text-brand">
            Open in Maps <ExternalLink className="h-3.5 w-3.5" />
          </span>
        </a>

        <div className="mt-3 grid grid-cols-2 gap-2">
          <Stat label="Window" value={<span className="text-sm">{windowLabel(job.scheduled_window, job.scheduled_end)}</span>} />
          <Stat
            label="Est. duration"
            value={
              <span className="flex items-center gap-1">
                <Clock className="h-4 w-4 text-ink-3" /> {duration(job.estimated_duration_mins)}
              </span>
            }
          />
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-1.5">
          <Pill className="bg-brand-soft text-brand-dark">{TIER_LABEL[job.service_tier]}</Pill>
          <Pill>{BOOKING_LABEL[job.booking_type]}</Pill>
          <Pill>
            {rooms.length} room{rooms.length === 1 ? "" : "s"}
          </Pill>
        </div>

        {job.layout_notes && (
          <div className="mt-3 flex gap-2 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
            <StickyNote className="mt-0.5 h-4 w-4 shrink-0" />
            <p>
              <span className="font-semibold">Layout notes: </span>
              {job.layout_notes}
            </p>
          </div>
        )}
      </Card>

      {pending && (
        <div className="mt-3 flex gap-3 rounded-2xl border border-orange-200 bg-orange-50 px-4 py-3 text-orange-900">
          <Hourglass className="mt-0.5 h-5 w-5 shrink-0 animate-pulse" />
          <div className="text-sm">
            <p className="font-bold">Waiting for customer to approve scope change</p>
            {pendingAdj && (
              <p className="mt-0.5">
                Proposed {money(num(pendingAdj.proposed_price))} · {duration(num(pendingAdj.proposed_duration_mins))}
                {pendingAdj.reason ? ` — “${pendingAdj.reason}”` : ""}
              </p>
            )}
            {canUpload && <p className="mt-0.5 text-orange-800/80">You can keep uploading room photos meanwhile.</p>}
          </div>
        </div>
      )}

      {/* ACCEPTED: pre-start scope check */}
      {stage === "accepted" && (
        <>
          <SectionTitle>Pre-start scope check</SectionTitle>
          <Card className="p-4">
            <div className="flex gap-3">
              <ScanSearch className="h-6 w-6 shrink-0 text-brand" />
              <p className="text-sm text-ink-2">
                Walk each room and compare it to the customer&apos;s photos. If conditions exceed what was booked,
                request a scope adjustment <span className="font-semibold">before</span> you start.
              </p>
            </div>
            <ScopeAdjustmentButton job={job} className="mt-3 w-full" />
          </Card>
          <div className="mt-3 space-y-3">
            {rooms.map((r, i) => (
              <Card key={r.id} className="p-2.5">
                <Photo src={r.customer_photo_url} alt={r.room_name} label={`${i + 1}. ${r.room_name}`} />
                <p className={clsx("mt-2 px-1 text-sm", r.customer_note ? "text-ink-2" : "text-ink-3")}>
                  {r.customer_note ? `“${r.customer_note}”` : "No notes for this room."}
                </p>
              </Card>
            ))}
          </div>
        </>
      )}

      {/* IN PROGRESS (or pending from in progress): room checklist */}
      {working && (
        <>
          <SectionTitle>
            Room checklist
          </SectionTitle>
          <Card className="mb-3 p-4">
            <div className="flex items-baseline justify-between">
              <span className="text-lg font-extrabold">
                {doneCount} of {rooms.length} rooms complete
              </span>
              <span className="text-xs font-semibold text-ink-3">Top to bottom</span>
            </div>
            <div className="mt-2 h-2.5 overflow-hidden rounded-full bg-surface-2">
              <div
                className="h-full rounded-full bg-brand transition-all duration-500"
                style={{ width: `${rooms.length ? (doneCount / rooms.length) * 100 : 0}%` }}
              />
            </div>
          </Card>
          <div className="space-y-3">
            {rooms.map((r, i) => (
              <RoomTaskCard
                key={r.id}
                room={r}
                index={i}
                open={effectiveOpen === r.id}
                onToggle={() => setOpenId(effectiveOpen === r.id ? null : r.id)}
                editable={canUpload}
                onChanged={patchRoom}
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

      {/* COMPLETED */}
      {completedData && (
        <>
          <SectionTitle>Payout summary</SectionTitle>
          <PayoutBreakdown data={completedData} />
          <SectionTitle>Before &amp; after</SectionTitle>
          <div className="space-y-3">
            {rooms.map((r) => (
              <Card key={r.id} className="p-3">
                <div className="mb-2 font-bold">{r.room_name}</div>
                <div className="grid grid-cols-2 gap-2">
                  <Photo src={r.crew_before_photo_url} alt={`${r.room_name} before`} label="Before" />
                  <Photo src={r.crew_after_photo_url} alt={`${r.room_name} after`} label="After" />
                </div>
              </Card>
            ))}
          </div>
        </>
      )}

      {job.status !== "completed" && (
        <ChatButton
          jobId={job.id}
          otherPartyName={customerName}
          // Float above the sticky action bar instead of covering it.
          className={stage === "accepted" || working ? "bottom-[calc(11rem+env(safe-area-inset-bottom))]!" : undefined}
        />
      )}

      {/* Sticky primary action */}
      {stage === "accepted" && (
        <>
          <BottomBarSpacer />
          <BottomBar>
            <ErrorNote>{actionError}</ErrorNote>
            <Button size="lg" full loading={acting} disabled={pending} onClick={startJob} className={clsx(actionError && "mt-2")}>
              <PlayCircle className="h-5 w-5" /> Start Cleaning
            </Button>
            {pending && <p className="mt-1.5 text-center text-xs text-ink-3">Waiting for the customer to answer your scope change.</p>}
          </BottomBar>
        </>
      )}
      {working && (
        <>
          <BottomBarSpacer />
          <BottomBar>
            <ErrorNote>{actionError}</ErrorNote>
            <Button size="lg" full loading={acting} disabled={!canComplete} onClick={completeJob} className={clsx(actionError && "mt-2")}>
              Complete Job · {money(payoutOf(job))}
            </Button>
            {!canComplete && completeHint && <p className="mt-1.5 truncate text-center text-xs text-ink-3">{completeHint}</p>}
          </BottomBar>
        </>
      )}

      <CompletionSheet data={summary} onClose={() => setSummary(null)} />
    </div>
  );
}
