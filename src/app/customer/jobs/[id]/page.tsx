"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import clsx from "clsx";
import {
  BadgeCheck,
  ArrowLeft,
  CalendarClock,
  Car,
  CalendarDays,
  CircleCheckBig,
  Clock,
  Columns2,
  Crown,
  Gem,
  MapPin,
  MessageCircle,
  Radar,
  ShieldCheck,
  StickyNote,
  Wrench,
  XCircle,
} from "lucide-react";
import { badgeLabels, parseBadges } from "@/lib/firstSteps";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card, EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { ChatButton, ChatDrawer } from "@/components/chat/ChatDrawer";
import { RescheduleSheet } from "@/components/schedule/RescheduleSheet";
import { canChangeTime } from "@/lib/ops";
import { ScopeAdjustmentPrompt } from "@/components/scope/Scope";
import { PaymentHistory } from "@/components/checkout/Receipt";
import { BalanceNotice } from "@/components/customer/tracker/BalanceNotice";
import { balanceStatus } from "@/lib/payments/receipt";
import { supabase } from "@/lib/supabase";
import { useDebouncedCallback, useRealtime } from "@/lib/realtime";
import { BOOKING_LABEL, TIER_LABEL, duration, errMsg, money, windowLabel } from "@/lib/format";
import { type FinalizeSummary, type Job, type JobPhoto, type JobRoom } from "@/lib/types";
import { balanceOf, groupPhotos, normalizeJob, roomKey, roomProgress, sortRooms } from "@/components/customer/data";
import { appointmentCalendar } from "@/lib/calendar";
import { StatusBar } from "@/components/customer/tracker/StatusBar";
import { RoomFeed } from "@/components/customer/tracker/RoomFeed";
import { WalkThrough } from "@/components/customer/tracker/WalkThrough";
import { ActionBarSpacer } from "@/components/customer/booking/ActionBar";
import { CancelSheet, cancelOutcome } from "@/components/customer/tracker/CancelSheet";
import { EntryNotesCard } from "@/components/customer/tracker/EntryNotesCard";
import { ThankCleaner } from "@/components/customer/tracker/ThankCleaner";
import { onTheWayLine } from "@/lib/thanks";

const FLASH_MS = 3500;

/** Rooms whose crew photos / completion changed since the last fetch. */
function changedRooms(prev: Map<string, JobRoom>, next: JobRoom[]): string[] {
  return next
    .filter((r) => {
      const p = prev.get(r.id);
      if (!p) return false;
      return (
        p.crew_before_photo_url !== r.crew_before_photo_url ||
        p.crew_after_photo_url !== r.crew_after_photo_url ||
        (!p.is_completed && r.is_completed)
      );
    })
    .map((r) => r.id);
}

export default function JobTrackerPage() {
  const params = useParams<{ id: string }>();
  const id = Array.isArray(params.id) ? params.id[0] : params.id;
  const { profile, refreshProfile } = useAuth();

  const [job, setJob] = useState<Job | null | undefined>(undefined); // undefined = loading, null = not found
  const [rooms, setRooms] = useState<JobRoom[]>([]);
  const [photos, setPhotos] = useState<JobPhoto[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [crewName, setCrewName] = useState<string | null>(null);
  const [badges, setBadges] = useState<string[]>([]);
  const [baselineRooms, setBaselineRooms] = useState<JobRoom[] | null>(null);
  const [compare, setCompare] = useState(false);
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const [finalized, setFinalized] = useState<FinalizeSummary | null>(null);
  const [touchUpSent, setTouchUpSent] = useState<number | null>(null);
  const [cancelOpen, setCancelOpen] = useState(false);
  const [timeOpen, setTimeOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const prevRooms = useRef<Map<string, JobRoom> | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

  const flashRooms = useCallback((ids: string[]) => {
    if (!ids.length) return;
    setFlash((f) => new Set([...f, ...ids]));
    timers.current.push(
      setTimeout(() => {
        setFlash((f) => {
          const n = new Set(f);
          ids.forEach((c) => n.delete(c));
          return n;
        });
      }, FLASH_MS),
    );
  }, []);

  const loadJob = useCallback(async () => {
    if (!id) return;
    const { data, error } = await supabase().from("jobs").select("*").eq("id", id).maybeSingle();
    if (error) {
      // Malformed ids come back as a uuid cast error — treat as not found.
      if (!/uuid/i.test(error.message)) setError(errMsg(error));
      setJob((j) => (j === undefined ? null : j));
      return;
    }
    setError(null);
    setJob(data ? normalizeJob(data as Job) : null);
  }, [id]);

  const loadRooms = useCallback(async () => {
    if (!id) return;
    const { data, error } = await supabase().from("job_rooms").select("*").eq("job_id", id).order("sort_order");
    if (error) {
      if (!/uuid/i.test(error.message)) setError(errMsg(error));
      return;
    }
    const next = sortRooms(data as JobRoom[]);
    if (prevRooms.current) flashRooms(changedRooms(prevRooms.current, next));
    prevRooms.current = new Map(next.map((r) => [r.id, r]));
    setRooms(next);
  }, [id, flashRooms]);

  const loadPhotos = useCallback(async () => {
    if (!id) return;
    const { data, error } = await supabase().from("job_photos").select("*").eq("job_id", id).order("created_at");
    if (!error) setPhotos((data as JobPhoto[]) ?? []);
  }, [id]);

  useEffect(() => {
    loadJob();
    loadRooms();
    loadPhotos();
  }, [loadJob, loadRooms, loadPhotos]);

  useEffect(() => {
    const t = timers.current;
    return () => t.forEach(clearTimeout);
  }, []);

  const loadJobSoon = useDebouncedCallback(loadJob, 150);
  const loadRoomsSoon = useDebouncedCallback(loadRooms, 150);
  const loadPhotosSoon = useDebouncedCallback(loadPhotos, 150);
  useRealtime(
    id
      ? [
          { table: "jobs", filter: `id=eq.${id}` },
          { table: "job_rooms", filter: `job_id=eq.${id}` },
          { table: "job_photos", filter: `job_id=eq.${id}` },
        ]
      : [],
    (p) => {
      if (p.table === "jobs") loadJobSoon();
      else if (p.table === "job_rooms") loadRoomsSoon();
      else {
        loadPhotosSoon();
        const rid = p.new?.room_id;
        if (p.eventType === "INSERT" && typeof rid === "string") flashRooms([rid]);
      }
    },
    [id, loadJobSoon, loadRoomsSoon, loadPhotosSoon, flashRooms],
  );

  // Crew name via job_people (other users' profile rows aren't readable). Falls back to "Your crew".
  const crewId = job?.crew_id ?? null;
  useEffect(() => {
    if (!crewId || !id) {
      setCrewName(null);
      return;
    }
    let alive = true;
    supabase()
      .rpc("job_people", { p_job_id: id })
      .then(({ data }) => {
        const people = Array.isArray(data) ? (data as { id: string; full_name: string | null }[]) : [];
        if (alive) setCrewName(people.find((p) => p.id === crewId)?.full_name || "Your crew");
      });
    return () => {
      alive = false;
    };
  }, [crewId, id]);

  // The cleaner's checks, as recorded by the owner. Nothing is shown when there are none, or on a database without them.
  useEffect(() => {
    setBadges([]);
    if (!crewId || !id) return;
    let alive = true;
    supabase()
      .rpc("job_cleaner_badges", { p_job_id: id })
      .then(
        ({ data, error }) => alive && !error && setBadges(badgeLabels(parseBadges(data))),
        () => {},
      );
    return () => {
      alive = false;
    };
  }, [crewId, id]);

  // Baseline rooms for "Compare to baseline" (any later clean of a home with a locked baseline).
  const baselineId = profile?.baseline_job_id ?? null;
  const hasOtherBaseline = !!baselineId && baselineId !== id;
  useEffect(() => {
    if (!hasOtherBaseline || !baselineId) {
      setBaselineRooms(null);
      return;
    }
    let alive = true;
    supabase()
      .from("job_rooms")
      .select("*")
      .eq("job_id", baselineId)
      .order("sort_order")
      .then(({ data }) => alive && setBaselineRooms(sortRooms((data as JobRoom[]) ?? [])));
    return () => {
      alive = false;
    };
  }, [hasOtherBaseline, baselineId]);

  const baselineMap = useMemo(() => {
    if (!baselineRooms) return null;
    const m = new Map<string, JobRoom>();
    for (const r of baselineRooms) if (r.crew_after_photo_url && !m.has(roomKey(r.room_name))) m.set(roomKey(r.room_name), r);
    return m;
  }, [baselineRooms]);
  const baselinePhotoUrls = useMemo(() => {
    if (!baselineMap) return undefined;
    const out = new Map<string, string>();
    for (const [k, r] of baselineMap) if (r.crew_after_photo_url) out.set(k, r.crew_after_photo_url);
    return out;
  }, [baselineMap]);
  const photoMap = useMemo(() => groupPhotos(photos), [photos]);

  if (job === undefined) return <PageLoader />;
  if (job === null)
    return (
      <EmptyState
        icon={<Radar className="h-10 w-10" />}
        title="Clean not found"
        body={error ?? "This clean doesn't exist or isn't yours."}
        action={
          <Link href="/customer/jobs" className="inline-flex h-11 items-center rounded-full bg-brand px-5 font-semibold text-white">
            Back to My Cleans
          </Link>
        }
      />
    );

  const { done, total, pct } = roomProgress(rooms);
  const review = job.status === "pending_review";
  const cancelled = job.status === "cancelled";
  const completed = job.status === "completed";
  const canCancel = job.status === "open" || job.status === "accepted";
  const canMove = canChangeTime(job);
  const canCompare = hasOtherBaseline && !!baselineMap && baselineMap.size > 0;
  const flaggedRooms = rooms.filter((r) => r.flagged).length;
  const balance = balanceOf(job);

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 pt-1">
        <Link
          href="/customer/jobs"
          className="flex h-10 w-10 items-center justify-center rounded-full bg-card shadow-card"
          aria-label="Back to My Cleans"
        >
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <div className="min-w-0">
          <h1 className="truncate text-xl font-extrabold leading-tight">{TIER_LABEL[job.service_tier]}</h1>
          <p className="truncate text-xs font-semibold text-ink-3">{BOOKING_LABEL[job.booking_type]}</p>
        </div>
      </div>

      <ErrorNote>{error}</ErrorNote>

      {finalized ? <ApprovedBanner s={finalized} card={job.payments_mode === "stripe" || balanceStatus(job) !== null} /> : completed && <CompletedBanner job={job} />}
      {cancelled && <CancelledBanner job={job} />}

      <StatusBar job={job} />

      {onTheWayLine(job, crewName) && (
        <Card className="flex items-center gap-3 p-4" role="status">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand-dark">
            <Car className="h-5 w-5" aria-hidden />
          </span>
          <p className="font-bold">{onTheWayLine(job, crewName)}</p>
        </Card>
      )}

      {completed && <ThankCleaner job={job} crewName={crewName} onTipped={() => void loadJob()} />}

      <BalanceNotice job={job} />

      <ScopeAdjustmentPrompt job={job} />

      {review && (
        <WalkThrough
          job={job}
          rooms={rooms}
          photos={photoMap}
          baselinePhotos={baselinePhotoUrls}
          onApproved={(s) => {
            setFinalized(s);
            loadJob();
            refreshProfile();
          }}
          onFlagged={(n) => {
            setTouchUpSent(n);
            loadJob();
            loadRooms();
          }}
        />
      )}

      {job.status === "touch_up" && (
        <Card className="flex items-start gap-3 border-2 border-orange-300 p-4">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-orange-100 text-orange-700">
            <Wrench className="h-5 w-5" />
          </span>
          <div>
            <p className="font-extrabold">Touch-up in progress</p>
            <p className="text-sm text-ink-2">
              {touchUpSent != null ? "Sent! " : ""}Your crew is re-doing {flaggedRooms || touchUpSent || "the flagged"} room
              {(flaggedRooms || touchUpSent) === 1 ? "" : "s"} and will post fresh After photos. You&apos;ll get a new
              walk-through when they&apos;re done. Approve or request a touch-up before the review deadline. The clean is approved automatically if the window expires.
            </p>
          </div>
        </Card>
      )}

      {!cancelled &&
        (job.crew_id ? (
          <div className="flex items-center gap-2">
            <div className="min-w-0 flex-1">
              <CrewCard name={crewName} status={job.status} badges={badges} />
            </div>
            {/* Inline (not floating) so it never covers prices or the walk-through on small phones. */}
            {!cancelled && <ChatButton inline jobId={job.id} otherPartyName={crewName ?? "Your crew"} />}
          </div>
        ) : (
          <Card className="flex items-center gap-3 p-4">
            <span className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700">
              <span className="absolute inset-0 animate-ping rounded-full bg-amber-200 opacity-60" />
              <Radar className="relative h-5 w-5" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="font-extrabold">Finding a crew near you</p>
              <p className="text-sm text-ink-2">Nearby crews see your neighborhood, room count, and payout. Your exact address and photos unlock once a cleaner accepts.</p>
            </div>
            {/* Nobody is assigned yet: messages go to the office, which answers as BrightClean. */}
            <ChatButton inline jobId={job.id} otherPartyName="BrightClean" />
          </Card>
        ))}
      {cancelled && (
        <Button variant="secondary" full className="whitespace-nowrap px-3" onClick={() => setChatOpen(true)}>
          <MessageCircle className="h-4 w-4 shrink-0" /> Message BrightClean
        </Button>
      )}

      {/* Summary */}
      <Card className="divide-y divide-line">
        <div className="grid grid-cols-3 gap-3 p-4 max-[379px]:gap-2 max-[379px]:px-3.5">
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-ink-3">Total</p>
            <p className="whitespace-nowrap text-xl font-extrabold tabular-nums max-[379px]:text-[17px]">{money(job.estimated_price)}</p>
          </div>
          <div>
            <p className="text-[11px] font-bold uppercase tracking-wider text-ink-3">Deposit</p>
            <p className="whitespace-nowrap text-xl font-extrabold tabular-nums max-[379px]:text-[17px]">{money(job.deposit_amount)}</p>
          </div>
          <div className="text-right">
            <p className="text-[11px] font-bold uppercase tracking-wider text-ink-3">{!completed ? "Balance" : balanceStatus(job) !== null && balanceStatus(job) !== "paid" ? "Balance due" : "Balance paid"}</p>
            <p className="whitespace-nowrap text-xl font-extrabold tabular-nums max-[379px]:text-[17px]">{cancelled ? "—" : money(balance)}</p>
          </div>
        </div>
        <div className="space-y-2 p-4 text-sm">
          <p className="flex items-start gap-2">
            <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
            <span>
              {job.address}
              {job.distance_miles != null && job.quote?.hub_name && (
                <span className="block text-xs text-ink-3">
                  {job.distance_miles} mi from {job.quote.hub_name} hub
                  {job.travel_fee > 0 && ` · ${money(job.travel_fee_cleaner)} of the travel fee goes to your cleaner`}
                </span>
              )}
            </span>
          </p>
          <p className="flex items-start gap-2">
            <CalendarDays className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
            <span>
              {windowLabel(job.scheduled_window, job.scheduled_end)}
              {canCancel && (
                <a download={`clearsweep-${job.id}.ics`}
                  href={`data:text/calendar;charset=utf-8,${encodeURIComponent(appointmentCalendar(job))}`}
                  className="block w-fit py-1 text-sm font-semibold text-brand underline underline-offset-2">
                  Add to calendar
                </a>
              )}
            </span>
          </p>
          <p className="flex items-start gap-2">
            <Clock className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
            About {duration(job.estimated_duration_mins)} of labor
          </p>
          {job.layout_notes && (
            <p className="flex items-start gap-2 text-ink-2">
              <StickyNote className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" /> {job.layout_notes}
            </p>
          )}
        </div>
      </Card>

      {!cancelled && <EntryNotesCard jobId={job.id} status={job.status} />}

      {/* Room feed (the walk-through panel covers it while reviewing) */}
      {!review && (
        <>
          <SectionTitle
            action={
              hasOtherBaseline ? (
                <button
                  type="button"
                  disabled={!canCompare}
                  onClick={() => setCompare((c) => !c)}
                  aria-pressed={compare}
                  aria-label={compare ? "Showing baseline" : "Compare to baseline"}
                  className={clsx(
                    "flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full px-3 text-xs font-extrabold transition disabled:opacity-40",
                    compare ? "bg-violet-600 text-white" : "bg-card text-violet-700 shadow-card",
                  )}
                >
                  <Columns2 className="h-3.5 w-3.5" />
                  {compare ? "Showing baseline" : (
                    <>
                      Compare<span className="max-[379px]:hidden"> to baseline</span>
                    </>
                  )}
                </button>
              ) : undefined
            }
          >
            Live photo feed · {done}/{total}
          </SectionTitle>
          <div className="h-1.5 overflow-hidden rounded-full bg-surface-2">
            <div className="h-full rounded-full bg-brand transition-all duration-700" style={{ width: `${pct}%` }} />
          </div>
          {compare && canCompare && (
            <p className="text-xs text-ink-3">Drag the slider: your Baseline Deep Clean&apos;s After photo vs today&apos;s After.</p>
          )}
          {hasOtherBaseline && !canCompare && baselineRooms !== null && (
            <p className="text-xs text-ink-3">No baseline photos found to compare against.</p>
          )}
          {rooms.length ? (
            <RoomFeed rooms={rooms} photos={photoMap} flash={flash} compare={compare && canCompare} baseline={baselineMap} />
          ) : (
            <p className="rounded-2xl bg-card px-4 py-5 text-center text-sm text-ink-3">No rooms on this clean.</p>
          )}
        </>
      )}

      {(canCancel || canMove) && (
        <>
          <div className="mt-2 flex gap-2">
            {canMove && (
              <Button variant="secondary" className="min-w-0 flex-1 whitespace-nowrap px-3" onClick={() => setTimeOpen(true)}>
                <CalendarClock className="h-4 w-4 shrink-0" /> Change time
              </Button>
            )}
            {canCancel && (
              <Button variant="secondary" className="min-w-0 flex-1 whitespace-nowrap px-3" onClick={() => setCancelOpen(true)}>
                <XCircle className="h-4 w-4 shrink-0" /> Cancel clean
              </Button>
            )}
          </div>
          {canCancel && <CancelNote job={job} />}
        </>
      )}
      {/* Mounted outside the status guards so its result screen survives a realtime refresh. */}
      <RescheduleSheet
        job={job}
        who="customer"
        open={timeOpen}
        onClose={() => setTimeOpen(false)}
        onDone={() => void loadJob()}
        onMessage={() => {
          setTimeOpen(false);
          setChatOpen(true);
        }}
      />
      <ChatDrawer jobId={job.id} otherPartyName={crewName ?? "BrightClean"} open={chatOpen} onClose={() => setChatOpen(false)} />
      {/* Outside the canCancel guard so the refund/kept result stays visible after status flips to cancelled. */}
      <CancelSheet onCancelled={() => { void loadJob(); void refreshProfile(); }} job={job} open={cancelOpen} onClose={() => setCancelOpen(false)} />

      <SectionTitle
        action={
          <button
            type="button"
            onClick={() => window.print()}
            className="text-xs font-bold text-brand hover:underline print:hidden"
          >
            Print receipt
          </button>
        }
      >
        Payments
      </SectionTitle>
      <PaymentHistory key={job.id + job.status} jobId={job.id} />

      {completed && <ReportIssueCard jobId={job.id} />}

      {review && <ActionBarSpacer />}
    </div>
  );
}

function ReportIssueCard({ jobId }: { jobId: string }) {
  const [open, setOpen] = useState(false);
  const [details, setDetails] = useState("");
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!details.trim()) return;
    setBusy(true);
    setErr(null);
    const { error } = await supabase().rpc("customer_report_issue", { p_job_id: jobId, p_details: details.trim() });
    setBusy(false);
    if (error) return setErr(errMsg(error));
    setSent(true);
    setDetails("");
  };

  if (sent) {
    return (
      <Card className="p-4 text-sm text-emerald-800 bg-emerald-50 border border-emerald-200">
        <p className="font-bold">Issue reported to BrightClean</p>
        <p className="mt-0.5 text-xs">Our team has been notified and will follow up with you promptly.</p>
      </Card>
    );
  }

  return (
    <Card className="p-4 print:hidden">
      {!open ? (
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-sm font-bold">Something missed or damaged?</p>
            <p className="text-xs text-ink-3">Report an issue to BrightClean within 30 days.</p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
            Report issue
          </Button>
        </div>
      ) : (
        <form onSubmit={submit} className="space-y-2.5">
          <p className="text-sm font-bold">Tell BrightClean what happened</p>
          <textarea
            rows={3}
            maxLength={1000}
            value={details}
            onChange={(e) => setDetails(e.target.value)}
            placeholder="Describe the room or item so our team can make it right…"
            aria-label="Issue details"
            className="w-full rounded-xl border border-line bg-surface-2 p-3 text-sm"
          />
          <ErrorNote>{err}</ErrorNote>
          <div className="flex gap-2">
            <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button type="submit" size="sm" loading={busy} disabled={!details.trim()}>
              Send to BrightClean
            </Button>
          </div>
        </form>
      )}
    </Card>
  );
}

function CancelNote({ job }: { job: Job }) {
  const o = cancelOutcome(job);
  if (o.deposit <= 0 && o.fee <= 0) return null;
  return (
    <p className="text-center text-xs text-ink-3">
      {o.refund
        ? `Free cancellation until ${o.freeHours} h before your clean.`
        : o.extraFee > 0
          ? `Within ${o.freeHours} h of the start: cancelling costs the ${money(o.fee)} late-cancellation fee.`
          : `Within ${o.freeHours} h of the start: cancelling keeps the ${money(o.deposit)} deposit.`}
    </p>
  );
}

function CrewCard({ name, status, badges }: { name: string | null; status: Job["status"]; badges: string[] }) {
  const [person, company] = (name ?? "Your crew").split(" · ");
  const initials = person
    .split(/\s+/)
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
  const line =
    status === "accepted"
      ? "Assigned · arriving in your window"
      : status === "completed"
        ? "Cleaned your home"
        : status === "pending_review"
          ? "Finished · waiting on your walk-through"
          : status === "touch_up"
            ? "Back on it · fixing flagged rooms"
            : status === "scope_adjustment_pending"
              ? "Waiting on your scope decision"
              : "Cleaning now · photos post live";
  return (
    <Card className="flex items-center gap-3 p-4">
      <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-ink text-base font-extrabold text-on-ink">
        {name ? initials : "…"}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate font-extrabold">{person}</p>
        <p className="truncate text-sm text-ink-2">
          {company ? `${company} · ` : ""}
          {line}
        </p>
        {badges.length > 0 && (
          <p className="mt-1.5 flex flex-wrap gap-1.5">
            <span className="sr-only">Checks on file with BrightClean:</span>
            {badges.map((b) => (
              <span key={b} className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                <BadgeCheck className="h-3 w-3" aria-hidden /> {b}
              </span>
            ))}
          </p>
        )}
      </div>
      <ShieldCheck className="h-5 w-5 shrink-0 text-brand" aria-label="Verified crew" />
    </Card>
  );
}

/** `card`: a card-paid job, where `balance_charged` is the amount now due and charged in the background. */
function ApprovedBanner({ s, card }: { s: FinalizeSummary; card: boolean }) {
  return (
    <Banner icon={<CircleCheckBig className="h-6 w-6" />} title="Approved. Thanks!">
      {s.balance_charged <= 0
        ? "Nothing more to pay."
        : card
          ? `We're charging the ${money(s.balance_charged)} balance to your card on file. You'll get a receipt when it's paid.`
          : `Balance of ${money(s.balance_charged)} charged.`}
      {s.baseline_locked && " Your baseline is locked: these After photos are the standard every future clean is checked against."}
      {s.plan_activated && (
        <span className="mt-1 flex items-center gap-1 font-bold">
          <Crown className="h-4 w-4" /> Plan activated
          {s.credits_added > 0 ? ` · +${s.credits_added} deep-clean credit${s.credits_added === 1 ? "" : "s"}` : ""}
        </span>
      )}
    </Banner>
  );
}

function CompletedBanner({ job }: { job: Job }) {
  if (job.booking_type === "baseline_deep")
    return (
      <Banner icon={<ShieldCheck className="h-6 w-6" />} title="Baseline locked">
        These After photos are your home&apos;s baseline.{" "}
        <Link href="/customer" className="font-bold underline">
          Book your next clean
        </Link>
      </Banner>
    );
  if (job.booking_type === "credit_deep")
    return (
      <Banner icon={<Gem className="h-6 w-6" />} title="Deep clean complete">
        Paid with a deep-clean credit. Tap &ldquo;Compare to baseline&rdquo; to see it next to your baseline.
      </Banner>
    );
  return (
    <Banner icon={<CircleCheckBig className="h-6 w-6" />} title="Clean complete">
      Tap &ldquo;Compare to baseline&rdquo; to see today&apos;s results next to your baseline.
    </Banner>
  );
}

function CancelledBanner({ job }: { job: Job }) {
  return (
    <Card className="flex items-start gap-3 p-4">
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-surface-2 text-ink-2">
        <XCircle className="h-6 w-6" />
      </span>
      <div>
        <p className="font-extrabold">Cancelled{job.cancelled_at ? ` ${new Date(job.cancelled_at).toLocaleDateString("en-US", { month: "short", day: "numeric" })}` : ""}</p>
        <p className="text-sm text-ink-2">
          {job.cancel_reason ? `“${job.cancel_reason}” · ` : ""}See the receipt below for the deposit refund or charge.
        </p>
      </div>
    </Card>
  );
}

function Banner({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 rounded-2xl bg-brand p-4 text-white shadow-card">
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/20">{icon}</span>
      <div>
        <p className="text-lg font-extrabold leading-tight">{title}</p>
        <div className="mt-0.5 text-sm text-white/90">{children}</div>
      </div>
    </div>
  );
}
