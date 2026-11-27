"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import clsx from "clsx";
import {
  ArrowLeft,
  CalendarDays,
  Clock,
  Columns2,
  Gift,
  MapPin,
  Radar,
  Repeat,
  ShieldCheck,
  StickyNote,
} from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Card, EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { ChatButton } from "@/components/chat/ChatDrawer";
import { ScopeAdjustmentPrompt } from "@/components/scope/Scope";
import { PaymentHistory } from "@/components/checkout/SimulatedCheckout";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { BOOKING_LABEL, TIER_LABEL, duration, errMsg, money, windowLabel } from "@/lib/format";
import { CREDITS_FOR_FREE_DEEP } from "@/lib/pricing";
import { num, type Job, type JobRoom } from "@/lib/types";
import { normalizeJob, roomProgress, sortRooms } from "@/components/customer/data";
import { StatusBar } from "@/components/customer/tracker/StatusBar";
import { RoomFeed, roomKey } from "@/components/customer/tracker/RoomFeed";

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
  const { profile } = useAuth();

  const [job, setJob] = useState<Job | null | undefined>(undefined); // undefined = loading, null = not found
  const [rooms, setRooms] = useState<JobRoom[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [crewName, setCrewName] = useState<string | null>(null);
  const [baselineRooms, setBaselineRooms] = useState<JobRoom[] | null>(null);
  const [compare, setCompare] = useState(false);
  const [flash, setFlash] = useState<Set<string>>(new Set());
  const prevRooms = useRef<Map<string, JobRoom> | null>(null);
  const timers = useRef<ReturnType<typeof setTimeout>[]>([]);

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
    if (prevRooms.current) {
      const changed = changedRooms(prevRooms.current, next);
      if (changed.length) {
        setFlash((f) => new Set([...f, ...changed]));
        timers.current.push(
          setTimeout(() => {
            setFlash((f) => {
              const n = new Set(f);
              changed.forEach((c) => n.delete(c));
              return n;
            });
          }, FLASH_MS),
        );
      }
    }
    prevRooms.current = new Map(next.map((r) => [r.id, r]));
    setRooms(next);
  }, [id]);

  useEffect(() => {
    loadJob();
    loadRooms();
  }, [loadJob, loadRooms]);

  useEffect(() => {
    const t = timers.current;
    return () => t.forEach(clearTimeout);
  }, []);

  useRealtime(
    id
      ? [
          { table: "jobs", filter: `id=eq.${id}` },
          { table: "job_rooms", filter: `job_id=eq.${id}` },
        ]
      : [],
    (p) => (p.table === "jobs" ? loadJob() : loadRooms()),
    [id, loadJob, loadRooms],
  );

  // Crew name (profiles are readable by any signed-in user).
  const crewId = job?.crew_id ?? null;
  useEffect(() => {
    if (!crewId) {
      setCrewName(null);
      return;
    }
    let alive = true;
    supabase()
      .from("profiles")
      .select("full_name")
      .eq("id", crewId)
      .maybeSingle()
      .then(({ data }) => alive && setCrewName((data as { full_name: string } | null)?.full_name || "Your crew"));
    return () => {
      alive = false;
    };
  }, [crewId]);

  // Baseline rooms for subscription maintenance comparison.
  const isMaintenance = job?.booking_type === "subscription_maintenance";
  const baselineId = profile?.baseline_job_id ?? null;
  useEffect(() => {
    if (!isMaintenance || !baselineId || baselineId === id) {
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
  }, [isMaintenance, baselineId, id]);

  const baselineMap = useMemo(() => {
    if (!baselineRooms) return null;
    const m = new Map<string, JobRoom>();
    for (const r of baselineRooms) if (!m.has(roomKey(r.room_name))) m.set(roomKey(r.room_name), r);
    return m;
  }, [baselineRooms]);

  if (job === undefined) return <PageLoader />;
  if (job === null)
    return (
      <EmptyState
        icon={<Radar className="h-10 w-10" />}
        title="Clean not found"
        body={error ?? "This job doesn't exist or isn't yours."}
        action={
          <Link href="/customer/jobs" className="inline-flex h-11 items-center rounded-full bg-brand px-5 font-semibold text-white">
            Back to My Cleans
          </Link>
        }
      />
    );

  const { done, total, pct } = roomProgress(rooms);
  const completed = job.status === "completed";
  const free = job.credits_redeemed > 0;
  const canCompare = isMaintenance && !!baselineMap && baselineMap.size > 0;

  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2 pt-1">
        <Link
          href="/customer/jobs"
          className="flex h-9 w-9 items-center justify-center rounded-full bg-white shadow-card"
          aria-label="Back to My Cleans"
        >
          <ArrowLeft className="h-5 w-5" />
        </Link>
        <div className="min-w-0">
          <h1 className="truncate text-xl font-extrabold leading-tight">{TIER_LABEL[job.service_tier]}</h1>
          <p className="truncate text-xs font-medium text-ink-3">{BOOKING_LABEL[job.booking_type]}</p>
        </div>
      </div>

      <ErrorNote>{error}</ErrorNote>

      {completed && <CompletedBanner job={job} credits={num(profile?.clean_credits)} />}

      <StatusBar job={job} />

      <ScopeAdjustmentPrompt job={job} />

      {job.crew_id ? (
        <CrewCard name={crewName} status={job.status} />
      ) : (
        <Card className="flex items-center gap-3 p-4">
          <span className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-amber-100 text-amber-700">
            <span className="absolute inset-0 animate-ping rounded-full bg-amber-200 opacity-60" />
            <Radar className="relative h-5 w-5" />
          </span>
          <div>
            <p className="font-bold">Finding a crew near you</p>
            <p className="text-sm text-ink-2">Nearby crews can see your room photos and payout right now.</p>
          </div>
        </Card>
      )}

      {/* Summary */}
      <Card className="divide-y divide-line">
        <div className="flex items-start justify-between gap-3 p-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Total</p>
            <p className="text-2xl font-extrabold tabular-nums">{free ? money(0) : money(job.estimated_price)}</p>
            {free && <p className="text-xs font-semibold text-brand-dark">Redeemed {job.credits_redeemed} Clean Credits</p>}
          </div>
          <div className="text-right">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Est. time</p>
            <p className="flex items-center justify-end gap-1 text-lg font-extrabold">
              <Clock className="h-4 w-4 text-ink-3" /> {duration(job.estimated_duration_mins)}
            </p>
          </div>
        </div>
        <div className="space-y-2 p-4 text-sm">
          <p className="flex items-start gap-2">
            <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-brand" /> {job.address}
          </p>
          <p className="flex items-start gap-2">
            <CalendarDays className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
            {windowLabel(job.scheduled_window, job.scheduled_end)}
          </p>
          {job.layout_notes && (
            <p className="flex items-start gap-2 text-ink-2">
              <StickyNote className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" /> {job.layout_notes}
            </p>
          )}
        </div>
      </Card>

      {/* Room feed */}
      <SectionTitle
        action={
          isMaintenance ? (
            <button
              type="button"
              disabled={!canCompare}
              onClick={() => setCompare((c) => !c)}
              aria-pressed={compare}
              className={clsx(
                "flex h-8 items-center gap-1.5 rounded-full px-3 text-xs font-bold transition disabled:opacity-40",
                compare ? "bg-ink text-white" : "bg-white text-ink shadow-card",
              )}
            >
              <Columns2 className="h-3.5 w-3.5" />
              {compare ? "Showing baseline" : "Compare to baseline"}
            </button>
          ) : undefined
        }
      >
        Rooms · {done}/{total} done
      </SectionTitle>
      <div className="h-1.5 overflow-hidden rounded-full bg-surface-2">
        <div className="h-full rounded-full bg-brand transition-all duration-700" style={{ width: `${pct}%` }} />
      </div>
      {compare && canCompare && (
        <p className="text-xs text-ink-3">Today&apos;s After photo next to the After photo from your Baseline Deep Clean.</p>
      )}
      {isMaintenance && !canCompare && baselineRooms !== null && (
        <p className="text-xs text-ink-3">No baseline photos found to compare against.</p>
      )}
      {rooms.length ? (
        <RoomFeed rooms={rooms} flash={flash} compare={compare && canCompare} baseline={baselineMap} />
      ) : (
        <p className="rounded-2xl bg-white px-4 py-5 text-center text-sm text-ink-3">No rooms on this job.</p>
      )}

      <SectionTitle>Payments</SectionTitle>
      <PaymentHistory jobId={job.id} />

      {job.crew_id && <div className="h-20" aria-hidden />}
      {job.crew_id && <ChatButton jobId={job.id} otherPartyName={crewName ?? "Your crew"} />}
    </div>
  );
}

function CrewCard({ name, status }: { name: string | null; status: Job["status"] }) {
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
        : status === "scope_adjustment_pending"
          ? "Waiting on your scope decision"
          : "Cleaning now · photos post live";
  return (
    <Card className="flex items-center gap-3 p-4">
      <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-full bg-ink text-base font-extrabold text-white">
        {name ? initials : "…"}
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate font-bold">{person}</p>
        <p className="truncate text-sm text-ink-2">
          {company ? `${company} · ` : ""}
          {line}
        </p>
      </div>
      <ShieldCheck className="h-5 w-5 shrink-0 text-brand" aria-label="Verified crew" />
    </Card>
  );
}

function CompletedBanner({ job, credits }: { job: Job; credits: number }) {
  if (job.booking_type === "pay_per_clean" && job.credits_redeemed === 0) {
    return (
      <Banner icon={<Gift className="h-6 w-6" />} title="+1 Clean Credit earned">
        You&apos;re at {Math.min(credits, CREDITS_FOR_FREE_DEEP)} / {CREDITS_FOR_FREE_DEEP} toward a free Deep Clean.
        {credits >= CREDITS_FOR_FREE_DEEP && (
          <Link href="/customer/book?type=pay_per_clean&tier=deep&redeem=1" className="ml-1 font-bold underline">
            Redeem now
          </Link>
        )}
      </Banner>
    );
  }
  if (job.booking_type === "subscription_deep_baseline") {
    return (
      <Banner icon={<ShieldCheck className="h-6 w-6" />} title="Baseline locked">
        These After photos are your home&apos;s visual Baseline. Maintenance cleans are now 20% off.
        <Link href="/customer/book?type=subscription_maintenance" className="ml-1 font-bold underline">
          Book one
        </Link>
      </Banner>
    );
  }
  if (job.booking_type === "subscription_maintenance") {
    return (
      <Banner icon={<Repeat className="h-6 w-6" />} title="Maintenance clean complete">
        Tap &ldquo;Compare to baseline&rdquo; to see today&apos;s results next to your Baseline.
      </Banner>
    );
  }
  return (
    <Banner icon={<Gift className="h-6 w-6" />} title="Free Deep Clean complete">
      Paid with {job.credits_redeemed} Clean Credits. Enjoy the sparkle.
    </Banner>
  );
}

function Banner({ icon, title, children }: { icon: React.ReactNode; title: string; children: React.ReactNode }) {
  return (
    <div className="flex items-start gap-3 rounded-2xl bg-brand p-4 text-white shadow-card">
      <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-white/20">{icon}</span>
      <div>
        <p className="text-lg font-extrabold leading-tight">{title}</p>
        <p className="mt-0.5 text-sm text-white/90">{children}</p>
      </div>
    </div>
  );
}
