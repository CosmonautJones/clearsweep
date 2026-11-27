"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { ChevronRight, Radar, Zap } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { EmptyState, ErrorNote, PageLoader, StatusBadge } from "@/components/ui";
import { JobMap, type MapPin } from "@/components/map/JobMap";
import { RadarJobCard, type RadarJob } from "@/components/crew/RadarJobCard";
import { JobDetailsSheet } from "@/components/crew/JobDetailsSheet";
import { Toast } from "@/components/crew/CrewUI";
import { ACTIVE_STATUSES, areaOf, fetchNames, fetchRoomsByJob, firstName, normalizeJob, payoutOf } from "@/components/crew/crewData";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { DEFAULT_CENTER, milesBetween } from "@/lib/geo";
import { errMsg, money } from "@/lib/format";
import type { Job } from "@/lib/types";
import { num } from "@/lib/types";

const RADII = [10, 25, 50] as const;
/** Fallback refresh: Realtime can't tell us when ANOTHER crew takes a job (the row leaves our RLS view). */
const POLL_MS = 20_000;

export default function CrewRadarPage() {
  const { profile, session } = useAuth();
  const uid = session?.user.id;
  const router = useRouter();

  const center = useMemo<[number, number]>(
    () => (profile?.lat != null && profile?.lng != null ? [num(profile.lat), num(profile.lng)] : DEFAULT_CENTER),
    [profile?.lat, profile?.lng],
  );
  const [radius, setRadius] = useState<number>(() => num(profile?.crew_radius_miles) || 25);

  const [openJobs, setOpenJobs] = useState<RadarJob[] | null>(null);
  const [active, setActive] = useState<(Job & { customerName: string })[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [acceptingId, setAcceptingId] = useState<string | null>(null);
  const [toast, setToast] = useState<{ msg: string; tone: "info" | "error" | "success" } | null>(null);
  const cardEls = useRef<Record<string, HTMLDivElement | null>>({});
  const loadSeq = useRef(0);
  const clearToast = useCallback(() => setToast(null), []);

  const load = useCallback(async () => {
    if (!uid) return;
    const seq = ++loadSeq.current;
    try {
      const sb = supabase();
      const [openRes, mineRes] = await Promise.all([
        sb.from("jobs").select("*").eq("status", "open").order("scheduled_window", { ascending: true }),
        sb.from("jobs").select("*").eq("crew_id", uid).in("status", ACTIVE_STATUSES).order("scheduled_window"),
      ]);
      if (openRes.error) throw openRes.error;
      if (mineRes.error) throw mineRes.error;
      const open = ((openRes.data ?? []) as Job[]).map(normalizeJob);
      const mine = ((mineRes.data ?? []) as Job[]).map(normalizeJob);
      const [rooms, names] = await Promise.all([
        fetchRoomsByJob(open.map((j) => j.id)),
        fetchNames([...open, ...mine].map((j) => j.customer_id)),
      ]);
      if (seq !== loadSeq.current) return; // a newer load superseded this one
      setOpenJobs(
        open.map((j) => ({
          ...j,
          rooms: rooms[j.id] ?? [],
          customerName: names[j.customer_id] ?? "Customer",
          distance: j.lat != null && j.lng != null ? milesBetween(center[0], center[1], j.lat, j.lng) : null,
        })),
      );
      setActive(mine.map((j) => ({ ...j, customerName: names[j.customer_id] ?? "Customer" })));
      setLoadError(null);
    } catch (e) {
      if (seq === loadSeq.current) setLoadError(errMsg(e));
    }
  }, [uid, center]);

  useEffect(() => {
    load();
  }, [load]);

  // Live: new jobs appear, taken jobs disappear. RLS scopes which rows we hear about.
  useRealtime([{ table: "jobs" }], () => load(), [load]);

  useEffect(() => {
    const t = setInterval(load, POLL_MS);
    const onVis = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [load]);

  const { inRadius, beyond } = useMemo(() => {
    const all = [...(openJobs ?? [])].sort((a, b) => (a.distance ?? 1e9) - (b.distance ?? 1e9));
    return {
      inRadius: all.filter((j) => j.distance == null || j.distance <= radius),
      beyond: all.filter((j) => j.distance != null && j.distance > radius),
    };
  }, [openJobs, radius]);

  // Drop a selection that's no longer visible (taken / out of radius).
  useEffect(() => {
    if (selectedId && !inRadius.some((j) => j.id === selectedId)) setSelectedId(null);
    if (detailsId && !(openJobs ?? []).some((j) => j.id === detailsId)) setDetailsId(null);
  }, [inRadius, openJobs, selectedId, detailsId]);

  const pins: MapPin[] = useMemo(
    () => [
      ...inRadius
        .filter((j) => j.lat != null && j.lng != null)
        .map((j) => ({ id: j.id, lat: j.lat!, lng: j.lng!, label: `$${Math.round(payoutOf(j))}` })),
      ...active
        .filter((j) => j.lat != null && j.lng != null)
        .map((j) => ({ id: j.id, lat: j.lat!, lng: j.lng!, label: "Active", active: true })),
    ],
    [inRadius, active],
  );

  const selectPin = useCallback(
    (id: string) => {
      if (active.some((j) => j.id === id)) {
        router.push(`/crew/jobs/${id}`);
        return;
      }
      setSelectedId(id);
      cardEls.current[id]?.scrollIntoView({ behavior: "smooth", block: "start" });
    },
    [active, router],
  );

  const accept = async (job: RadarJob) => {
    setAcceptingId(job.id);
    const { error } = await supabase().rpc("accept_job", { p_job_id: job.id });
    if (error) {
      setAcceptingId(null);
      const taken = /already taken/i.test(error.message);
      setToast({
        msg: taken ? "Too slow — another crew grabbed that job." : errMsg(error),
        tone: "error",
      });
      setDetailsId(null);
      load();
      return;
    }
    router.push(`/crew/jobs/${job.id}`);
  };

  const details = (openJobs ?? []).find((j) => j.id === detailsId) ?? null;
  const primaryActive = active.find((j) => j.status !== "accepted") ?? active[0];

  if (!openJobs && !loadError) return <PageLoader />;

  return (
    <div className="-mt-3">
      {primaryActive && (
        <div className="sticky top-[57px] z-[400] -mx-4 bg-surface/95 px-4 pb-1 pt-3 backdrop-blur">
          <Link
            href={`/crew/jobs/${primaryActive.id}`}
            className="flex items-center gap-3 rounded-2xl bg-ink px-4 py-3 text-white shadow-card active:scale-[0.99]"
          >
            <span className="relative flex h-2.5 w-2.5">
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand opacity-75" />
              <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-brand" />
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[11px] font-bold uppercase tracking-wider text-white/60">
                Active job{active.length > 1 ? ` · ${active.length} total` : ""}
              </div>
              <div className="truncate text-[15px] font-bold">
                {firstName(primaryActive.customerName)} · {areaOf(primaryActive.address)} · {money(payoutOf(primaryActive))}
              </div>
            </div>
            <StatusBadge status={primaryActive.status} className="shrink-0" />
            <ChevronRight className="h-5 w-5 shrink-0 text-white/70" />
          </Link>
        </div>
      )}

      {/* Dasher-style status strip */}
      <div className="mt-3 flex items-center justify-between gap-2 rounded-2xl bg-white px-3 py-2.5 shadow-card">
        <div className="flex min-w-0 items-center gap-2">
          <span className="relative flex h-3 w-3 shrink-0">
            <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand opacity-60" />
            <span className="relative inline-flex h-3 w-3 rounded-full bg-brand" />
          </span>
          <div className="min-w-0">
            <div className="text-sm font-extrabold leading-tight">You&apos;re online</div>
            <div className="truncate text-xs text-ink-3">
              {radius} mi radius · {inRadius.length} job{inRadius.length === 1 ? "" : "s"} nearby
            </div>
          </div>
        </div>
        <div className="flex shrink-0 rounded-full bg-surface-2 p-0.5" role="radiogroup" aria-label="Search radius">
          {RADII.map((r) => (
            <button
              key={r}
              role="radio"
              aria-checked={radius === r}
              onClick={() => setRadius(r)}
              className={clsx(
                "rounded-full px-2.5 py-1 text-xs font-bold transition",
                radius === r ? "bg-ink text-white shadow" : "text-ink-3",
              )}
            >
              {r} mi
            </button>
          ))}
        </div>
      </div>

      <JobMap
        center={center}
        radiusMiles={radius}
        pins={pins}
        selectedId={selectedId}
        onSelect={selectPin}
        className="mt-3 h-[42vh] min-h-[240px] rounded-2xl border border-line/60 shadow-card"
      />

      <ErrorNote>{loadError}</ErrorNote>

      <div className="mb-2 mt-5 flex items-center justify-between px-1">
        <h2 className="text-[13px] font-bold uppercase tracking-wider text-ink-3">Available jobs</h2>
        <span className="flex items-center gap-1 text-xs font-semibold text-brand">
          <Zap className="h-3.5 w-3.5" /> Live
        </span>
      </div>

      {inRadius.length === 0 ? (
        <EmptyState
          icon={<Radar className="h-10 w-10" />}
          title="No open jobs in your radius"
          body={
            beyond.length
              ? `${beyond.length} job${beyond.length === 1 ? "" : "s"} just outside ${radius} mi.`
              : "Stay online — new bookings pop up here the moment customers book."
          }
          action={
            beyond.length > 0 && radius < 50 ? (
              <button onClick={() => setRadius(50)} className="text-sm font-bold text-brand">
                Expand to 50 mi
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="space-y-3">
          {inRadius.map((j) => (
            <RadarJobCard
              key={j.id}
              job={j}
              selected={j.id === selectedId}
              accepting={acceptingId === j.id}
              cardRef={(el) => {
                cardEls.current[j.id] = el;
              }}
              onSelect={() => setSelectedId(j.id)}
              onDetails={() => {
                setSelectedId(j.id);
                setDetailsId(j.id);
              }}
              onAccept={() => accept(j)}
            />
          ))}
          {beyond.length > 0 && radius < 50 && (
            <button
              onClick={() => setRadius(50)}
              className="w-full rounded-2xl border border-dashed border-line py-3 text-sm font-semibold text-ink-3"
            >
              {beyond.length} more job{beyond.length === 1 ? "" : "s"} beyond {radius} mi · show
            </button>
          )}
        </div>
      )}

      <JobDetailsSheet
        job={details}
        onClose={() => setDetailsId(null)}
        accepting={!!details && acceptingId === details.id}
        onAccept={() => details && accept(details)}
      />

      <Toast message={toast?.msg ?? null} tone={toast?.tone} onDone={clearToast} />
    </div>
  );
}
