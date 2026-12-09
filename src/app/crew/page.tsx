"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { AlertTriangle, ChevronRight, LayoutList, Map as MapIcon, Moon, Navigation, Power, Radar, Zap } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, ErrorNote, PageLoader, StatusBadge } from "@/components/ui";
import { JobMap, type MapHub, type MapPin } from "@/components/map/JobMap";
import { RadarJobCard, type RadarJob } from "@/components/crew/RadarJobCard";
import { JobDetailsSheet } from "@/components/crew/JobDetailsSheet";
import { Toast } from "@/components/crew/CrewUI";
import { Sheet } from "@/components/ui/Sheet";
import { ClashingClean } from "@/components/ops/ClashingClean";
import { refusalOf } from "@/lib/refusals";
import { CrewPausedHome } from "@/components/crew/CrewPaused";
import { isCrewPaused } from "@/lib/authLogic";
import {
  ACTIVE_STATUSES,
  areaOf,
  byAttention,
  earnedAt,
  fetchNames,
  fetchRoomsByJob,
  firstName,
  isToday,
  normalizeJob,
  payoutOf,
} from "@/components/crew/crewData";
import { acceptJob, isTakenError, setOnline as rpcSetOnline } from "@/components/crew/crewActions";
import { supabase } from "@/lib/supabase";
import { useDebouncedCallback, useRealtime } from "@/lib/realtime";
import { DEFAULT_CENTER, milesBetween } from "@/lib/geo";
import { STATUS_LABEL, errMsg, money } from "@/lib/format";
import type { Hub, Job, JobRoom, JobStatus } from "@/lib/types";
import { num } from "@/lib/types";

const RADII = [10, 25, 50] as const;
/** Fallback refresh: Realtime can't tell us when ANOTHER crew takes a job (the row leaves our RLS view). */
const POLL_MS = 20_000;

type ActiveJob = Job & { customerName: string };


/** Compact status words for the active-job banner so the customer/area line keeps its room at 320px. */
const BANNER_LABEL: Partial<Record<JobStatus, string>> = {
  accepted: "Assigned",
  in_progress: "Cleaning",
  scope_adjustment_pending: "Scope pending",
  pending_review: "In review",
};
export default function CrewRadarPage() {
  const { profile, session, refreshProfile } = useAuth();
  const uid = session?.user.id;
  const router = useRouter();
  // Deactivated by the owner: no open-job feed, no go-online control; assigned jobs stay reachable.
  const paused = isCrewPaused(profile);

  const center = useMemo<[number, number]>(
    () => (profile?.lat != null && profile?.lng != null ? [num(profile.lat), num(profile.lng)] : DEFAULT_CENTER),
    [profile?.lat, profile?.lng],
  );
  const [radius, setRadius] = useState<number>(() => {
    const r = num(profile?.crew_radius_miles);
    return RADII.includes(r as (typeof RADII)[number]) ? r : 25;
  });

  // Online (profiles.online via set_online). Optimistic; profile is the source of truth.
  const profileOnline = profile?.online !== false;
  const [online, setOnline] = useState(profileOnline);
  const [togglingOnline, setTogglingOnline] = useState(false);
  useEffect(() => setOnline(profileOnline), [profileOnline]);

  const [openJobs, setOpenJobs] = useState<RadarJob[] | null>(null);
  const [active, setActive] = useState<ActiveJob[]>([]);
  const [today, setToday] = useState(0);
  const [hubs, setHubs] = useState<MapHub[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detailsId, setDetailsId] = useState<string | null>(null);
  const [acceptingId, setAcceptingId] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<"closest" | "pay" | "soonest">("closest");
  const [listView, setListView] = useState(false);
  const [toast, setToast] = useState<{ msg: string; tone: "info" | "error" | "success" } | null>(null);
  const clearToast = useCallback(() => setToast(null), []);
  // 0.8.1: the accept was refused because this cleaner already has a clean in that arrival window.
  const [clash, setClash] = useState<{ message: string; otherJobId: string | null } | null>(null);

  const loadSeq = useRef(0);
  const load = useCallback(async () => {
    if (!uid) return;
    const seq = ++loadSeq.current;
    try {
      const sb = supabase();
      const startOfDay = new Date();
      startOfDay.setHours(0, 0, 0, 0);
      const [openRes, mineRes, doneRes] = await Promise.all([
        paused
          ? Promise.resolve({ data: [] as (Job & { job_rooms?: JobRoom[] })[], error: null, fromRpc: true })
          : sb.rpc("crew_radar_jobs", { p_radius_miles: 50 }).then(async (r) => {
              if (!r.error && Array.isArray(r.data)) {
                return { data: r.data as (Job & { job_rooms?: JobRoom[] })[], error: null, fromRpc: true };
              }
              const legacy = await sb.from("jobs").select("*").eq("status", "open").order("scheduled_window", { ascending: true });
              return { data: (legacy.data ?? []) as (Job & { job_rooms?: JobRoom[] })[], error: legacy.error, fromRpc: false };
            }),
        sb.from("jobs").select("*").eq("crew_id", uid).in("status", ACTIVE_STATUSES).order("scheduled_window"),
        sb
          .from("jobs")
          .select("id, crew_payout, tip_amount, approved_at, completed_at, submitted_at")
          .eq("crew_id", uid)
          .eq("status", "completed")
          .gte("updated_at", startOfDay.toISOString()),
      ]);
      if (openRes.error) throw openRes.error;
      if (mineRes.error) throw mineRes.error;
      const openRaw = openRes.data ?? [];
      const open = openRaw.map((j) => normalizeJob(j as Job));
      const mine = ((mineRes.data ?? []) as Job[]).map(normalizeJob);
      const [rooms, names] = await Promise.all([
        openRes.fromRpc ? Promise.resolve({} as Record<string, JobRoom[]>) : fetchRoomsByJob(open.map((j) => j.id)),
        fetchNames([...(openRes.fromRpc ? [] : open), ...mine].map((j) => j.customer_id).filter(Boolean)),
      ]);
      if (seq !== loadSeq.current) return; // a newer load superseded this one
      setOpenJobs(
        open.map((j, idx) => {
          const raw = openRaw[idx] as (Job & { job_rooms?: JobRoom[]; distance_miles?: number | null }) | undefined;
          const jobRooms = openRes.fromRpc ? (raw?.job_rooms ?? []) : (rooms[j.id] ?? []);
          const dist =
            openRes.fromRpc && raw?.distance_miles != null
              ? num(raw.distance_miles)
              : j.lat != null && j.lng != null
                ? milesBetween(center[0], center[1], j.lat, j.lng)
                : null;
          return {
            ...j,
            address_redacted: openRes.fromRpc ? true : j.address_redacted,
            rooms: jobRooms,
            customerName: j.customer_id ? (names[j.customer_id] ?? "Customer") : "Customer",
            distance: dist,
          };
        }),
      );
      setActive(mine.map((j) => ({ ...j, customerName: names[j.customer_id] ?? "Customer" })).sort(byAttention));
      // Today: completed today (including tips) + everything awaiting the customer's walk-through.
      const doneToday = ((doneRes.data ?? []) as Pick<Job, "crew_payout" | "tip_amount" | "approved_at" | "completed_at" | "submitted_at">[])
        .filter((j) => isToday(earnedAt(j)))
        .reduce((s, j) => s + payoutOf(j) + num(j.tip_amount), 0);
      const pending = mine.filter((j) => j.status === "pending_review").reduce((s, j) => s + payoutOf(j), 0);
      setToday(Math.round((doneToday + pending) * 100) / 100);
      setLoadError(null);
    } catch (e) {
      // Keep showing the last good data; just surface the error.
      if (seq === loadSeq.current) {
        setLoadError(errMsg(e));
        setOpenJobs((j) => j ?? []);
      }
    }
  }, [uid, center, paused]);

  useEffect(() => {
    load();
  }, [load]);

  // Hubs + free radius (static-ish; load once).
  useEffect(() => {
    let alive = true;
    (async () => {
      const sb = supabase();
      const [hubRes, rcRes] = await Promise.all([
        sb.from("hubs").select("*").eq("active", true),
        sb.from("rate_card").select("travel_free_miles").limit(1).maybeSingle(),
      ]);
      if (!alive || hubRes.error) return;
      const fallback = rcRes.data ? num((rcRes.data as { travel_free_miles: unknown }).travel_free_miles) : null;
      setHubs(
        ((hubRes.data ?? []) as Hub[]).map((h) => ({
          lat: num(h.lat),
          lng: num(h.lng),
          label: h.name,
          freeRadiusMiles: h.free_radius_miles != null ? num(h.free_radius_miles) : fallback,
        })),
      );
    })().catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  // Live: new jobs appear (via notifications even under tight open-job RLS), taken jobs disappear.
  const loadSoon = useDebouncedCallback(load, 250);
  // Only this cleaner's jobs: the database never sends a cleaner anyone else's job changes anyway, and the
  // filter spares it a permission check per cleaner on every change. New offers arrive as notifications.
  useRealtime(
    uid ? [{ table: "jobs", filter: `crew_id=eq.${uid}` }, { table: "notifications", filter: `user_id=eq.${uid}` }] : [],
    () => loadSoon(),
    [loadSoon, uid],
  );

  useEffect(() => {
    const t = setInterval(load, POLL_MS);
    const onVis = () => document.visibilityState === "visible" && load();
    document.addEventListener("visibilitychange", onVis);
    return () => {
      clearInterval(t);
      document.removeEventListener("visibilitychange", onVis);
    };
  }, [load]);

  const pickRadius = (r: number) => {
    setRadius(r);
    void supabase().rpc("save_crew_profile", { p_radius_miles: r });
  };

  const hasConflict = useCallback(
    (offer: RadarJob) => {
      const aStart = new Date(offer.scheduled_window).getTime();
      const aEnd = offer.scheduled_end ? new Date(offer.scheduled_end).getTime() : aStart + 2 * 3_600_000;
      return active.some((m) => {
        if (!["accepted", "in_progress", "scope_adjustment_pending"].includes(m.status)) return false;
        const bStart = new Date(m.scheduled_window).getTime();
        const bEnd = m.scheduled_end ? new Date(m.scheduled_end).getTime() : bStart + 2 * 3_600_000;
        return aStart < bEnd && bStart < aEnd;
      });
    },
    [active],
  );

  const { inRadius, beyond } = useMemo(() => {
    const all = [...(openJobs ?? [])].sort((a, b) => {
      if (sortBy === "pay") return payoutOf(b) - payoutOf(a);
      if (sortBy === "soonest") return new Date(a.scheduled_window).getTime() - new Date(b.scheduled_window).getTime();
      return (a.distance ?? 1e9) - (b.distance ?? 1e9);
    });
    return {
      inRadius: all.filter((j) => j.distance == null || j.distance <= radius),
      beyond: all.filter((j) => j.distance != null && j.distance > radius),
    };
  }, [openJobs, radius, sortBy]);

  const offers = useMemo(() => (online ? inRadius : []), [online, inRadius]);

  // Keep a valid selection: default to the closest offer; drop ones that vanished.
  useEffect(() => {
    if (!offers.length) {
      if (selectedId) setSelectedId(null);
    } else if (!selectedId || !offers.some((j) => j.id === selectedId)) {
      setSelectedId(offers[0].id);
    }
    if (detailsId && !(openJobs ?? []).some((j) => j.id === detailsId)) setDetailsId(null);
  }, [offers, openJobs, selectedId, detailsId]);

  const pins: MapPin[] = useMemo(
    () => [
      ...offers
        .filter((j) => j.lat != null && j.lng != null)
        .map((j) => ({ id: j.id, lat: j.lat!, lng: j.lng!, label: `$${Math.round(payoutOf(j))}` })),
      ...active
        .filter((j) => j.lat != null && j.lng != null)
        .map((j) => ({ id: j.id, lat: j.lat!, lng: j.lng!, label: "Active", active: true })),
    ],
    [offers, active],
  );

  // ---- Offer card stack (horizontal snap carousel) <-> map selection ----
  const rail = useRef<HTMLDivElement>(null);
  const programmatic = useRef(0);
  const scrollToCard = useCallback((id: string) => {
    const box = rail.current;
    const el = box?.querySelector<HTMLElement>(`[data-job-id="${id}"]`);
    if (!box || !el) return;
    programmatic.current = Date.now();
    box.scrollTo({ left: el.offsetLeft - (box.clientWidth - el.clientWidth) / 2, behavior: "smooth" });
  }, []);
  const onRailScroll = useCallback(() => {
    if (Date.now() - programmatic.current < 700) return;
    const box = rail.current;
    if (!box) return;
    const mid = box.scrollLeft + box.clientWidth / 2;
    let best: string | null = null;
    let bestD = Infinity;
    for (const el of Array.from(box.querySelectorAll<HTMLElement>("[data-job-id]"))) {
      const d = Math.abs(el.offsetLeft + el.clientWidth / 2 - mid);
      if (d < bestD) {
        bestD = d;
        best = el.dataset.jobId ?? null;
      }
    }
    if (best) setSelectedId(best);
  }, []);

  const selectPin = useCallback(
    (id: string) => {
      if (active.some((j) => j.id === id)) {
        router.push(`/crew/jobs/${id}`);
        return;
      }
      setSelectedId(id);
      scrollToCard(id);
    },
    [active, router, scrollToCard],
  );

  const accept = async (job: RadarJob) => {
    setAcceptingId(job.id);
    try {
      await acceptJob(job.id);
      router.push(`/crew/jobs/${job.id}`);
    } catch (e) {
      setAcceptingId(null);
      const refusal = refusalOf(e);
      // A clash needs reading and a way to the other clean: a sheet, not a toast that fades.
      if (refusal?.kind === "overlap") setClash(refusal);
      else setToast({ msg: isTakenError(e) ? "Too slow — another crew grabbed that job." : errMsg(e), tone: "error" });
      setDetailsId(null);
      load();
    }
  };

  const toggleOnline = async () => {
    const next = !online;
    setOnline(next);
    setTogglingOnline(true);
    try {
      await rpcSetOnline(next);
      await refreshProfile();
      setToast({ msg: next ? "You're online — offers are live." : "You're offline. Offers paused.", tone: next ? "success" : "info" });
    } catch (e) {
      setOnline(!next);
      setToast({ msg: errMsg(e), tone: "error" });
    } finally {
      setTogglingOnline(false);
    }
  };

  const details = (openJobs ?? []).find((j) => j.id === detailsId) ?? null;
  const primaryActive = active[0];
  const selectedIdx = offers.findIndex((j) => j.id === selectedId);

  if (!openJobs) return <PageLoader />;
  if (paused) {
    return (
      <>
        {loadError && (
          <div className="mb-3">
            <ErrorNote>{loadError}</ErrorNote>
          </div>
        )}
        <CrewPausedHome active={active} />
      </>
    );
  }

  return (
    <div className="-mx-4 -mt-3">
      {/* ===== Dark map radar ===== */}
      <div className="relative h-[58vh] min-h-[380px] bg-[#16181d]">
        <JobMap
          dark
          center={center}
          radiusMiles={radius}
          pins={pins}
          hubs={hubs}
          selectedId={selectedId}
          onSelect={selectPin}
          insetTop={primaryActive ? 196 : 100}
          insetBottom={32}
          homeLabel="your base"
          className="absolute! inset-0"
        />

        {!online && (
          <div className="pointer-events-none absolute inset-0 z-[400] flex items-center justify-center bg-black/60 backdrop-grayscale">
            <div className="flex items-center gap-2 rounded-full bg-black/70 px-4 py-2 text-sm font-bold text-white/90">
              <Moon className="h-4 w-4" /> You&apos;re offline
            </div>
          </div>
        )}

        {/* Floating top bar */}
        <div className="absolute inset-x-3 top-3 z-[410] space-y-2">
          <div className="flex items-center justify-between gap-2">
            <button
              onClick={toggleOnline}
              disabled={togglingOnline}
              aria-pressed={online}
              className={clsx(
                "flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full px-3.5 py-2 text-xs font-extrabold shadow-lg transition active:scale-95 disabled:opacity-70",
                online ? "bg-emerald-500 text-zinc-950" : "border border-zinc-700 bg-zinc-900 text-zinc-300",
              )}
            >
              {online ? (
                <span className="relative flex h-2 w-2">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-zinc-950 opacity-60" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-zinc-950" />
                </span>
              ) : (
                <Power className="h-3.5 w-3.5" />
              )}
              {online ? `Online · ${radius} mi` : "Offline · Paused"}
            </button>

            <Link
              href="/crew/earnings"
              className="flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border border-zinc-700 bg-zinc-900/90 px-3.5 py-1.5 text-white shadow-lg backdrop-blur"
              title="Completed today + awaiting walk-through"
            >
              <span className="text-[11px] font-semibold text-zinc-400">Today</span>
              <span className="text-sm font-black tabular-nums text-emerald-400">{money(today)}</span>
            </Link>
          </div>

          <div className="flex items-center justify-between gap-2">
            <div className="flex rounded-full border border-zinc-700 bg-zinc-900/90 p-0.5 shadow-lg backdrop-blur" role="radiogroup" aria-label="Search radius">
              {RADII.map((r) => (
                <button
                  key={r}
                  role="radio"
                  aria-checked={radius === r}
                  onClick={() => pickRadius(r)}
                  className={clsx(
                    "h-9 rounded-full px-3 text-xs font-bold transition",
                    radius === r ? "bg-white text-zinc-950" : "text-zinc-400",
                  )}
                >
                  {r} mi
                </button>
              ))}
            </div>
            {hubs.length > 0 && (
              <span className="rounded-full bg-zinc-900/80 px-2.5 py-1 text-[10px] font-bold text-emerald-300 backdrop-blur">
                ◌ Free-travel zone
              </span>
            )}
          </div>

          {primaryActive && (
            <Link
              href={`/crew/jobs/${primaryActive.id}`}
              className={clsx(
                "flex items-center gap-3 rounded-2xl px-3.5 py-2.5 text-white shadow-xl active:scale-[0.99]",
                primaryActive.status === "touch_up" ? "bg-orange-600" : "bg-zinc-900/95 ring-1 ring-white/10",
              )}
            >
              {primaryActive.status === "touch_up" ? (
                <AlertTriangle className="h-5 w-5 shrink-0" />
              ) : (
                <span className="relative flex h-2.5 w-2.5 shrink-0">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand opacity-75" />
                  <span className="relative inline-flex h-2.5 w-2.5 rounded-full bg-brand" />
                </span>
              )}
              <div className="min-w-0 flex-1">
                <div className="text-[10px] font-bold uppercase tracking-wider text-white/60">
                  {primaryActive.status === "touch_up" ? "Touch-up requested" : "Active job"}
                  {active.length > 1 ? ` · ${active.length} total` : ""}
                </div>
                <div className="truncate text-sm font-bold">
                  {/* Payout first so truncation only ever eats the area name. */}
                  {money(payoutOf(primaryActive))} · {firstName(primaryActive.customerName)} · {areaOf(primaryActive.address)}
                </div>
              </div>
              {primaryActive.status !== "touch_up" && (
                <StatusBadge
                  status={primaryActive.status}
                  label={BANNER_LABEL[primaryActive.status] ?? STATUS_LABEL[primaryActive.status]}
                  className="shrink-0 px-2 py-0.5 text-[10px]"
                />
              )}
              <ChevronRight className="h-5 w-5 shrink-0 text-white/70" />
            </Link>
          )}
        </div>
      </div>

      {/* ===== Bottom offer sheet ===== */}
      <div className="relative z-[420] -mt-6 min-h-[34vh] rounded-t-[28px] bg-card pb-4 shadow-[0_-10px_30px_rgba(0,0,0,0.35)]">
        <div className="mx-auto mt-2.5 h-1 w-10 rounded-full bg-line" />

        {!online ? (
          <div className="flex flex-col items-center px-6 py-8 text-center">
            <div className="mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-surface-2 text-ink-3">
              <Navigation className="h-6 w-6" />
            </div>
            <h3 className="text-base font-extrabold">You&apos;re offline</h3>
            <p className="mt-1 max-w-xs text-sm text-ink-3">Go online to see pre-photographed cleaning requests inside your radius.</p>
            <Button className="mt-4 px-8 shadow-lg shadow-brand/25" loading={togglingOnline} onClick={toggleOnline}>
              Go online now
            </Button>
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2 px-5 pb-2 pt-3">
              <div>
                <h2 className="text-base font-extrabold">
                  {offers.length ? `${offers.length} offer${offers.length === 1 ? "" : "s"} near you` : "No offers right now"}
                </h2>
                <p className="text-xs text-ink-3">
                  Within {radius} mi · {sortBy === "closest" ? "closest first" : sortBy === "pay" ? "highest pay" : "soonest first"}
                </p>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setListView((v) => !v)}
                  aria-pressed={listView}
                  className="inline-flex h-9 items-center gap-1 rounded-full bg-surface-2 px-3 text-xs font-bold text-ink-2 hover:bg-line"
                >
                  {listView ? <MapIcon className="h-3.5 w-3.5" /> : <LayoutList className="h-3.5 w-3.5" />}
                  {listView ? "Carousel" : "List"}
                </button>
                <span className="flex items-center gap-1 text-xs font-bold text-brand">
                  <Zap className="h-3.5 w-3.5" /> Live
                </span>
              </div>
            </div>

            {offers.length > 1 && (
              <div className="flex gap-1.5 px-5 pb-2" role="radiogroup" aria-label="Sort offers">
                {(
                  [
                    ["closest", "Closest"],
                    ["pay", "Highest pay"],
                    ["soonest", "Soonest"],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    role="radio"
                    aria-checked={sortBy === key}
                    onClick={() => setSortBy(key)}
                    className={clsx(
                      "h-8 rounded-full px-3 text-xs font-bold transition",
                      sortBy === key ? "bg-ink text-on-ink" : "bg-surface-2 text-ink-2 hover:bg-line",
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            {loadError && (
              <div className="px-5 pb-2">
                <ErrorNote>{loadError}</ErrorNote>
              </div>
            )}

            {offers.length === 0 ? (
              <div className="flex flex-col items-center px-6 py-6 text-center">
                <Radar className="mb-2 h-10 w-10 text-ink-3" />
                <p className="font-semibold">All nearby jobs cleared</p>
                <p className="mt-1 text-sm text-ink-3">
                  {beyond.length
                    ? `${beyond.length} job${beyond.length === 1 ? "" : "s"} just outside ${radius} mi.`
                    : "Stay online — new bookings pop up here the moment customers book."}
                </p>
                {beyond.length > 0 && radius < 50 && (
                  <button onClick={() => setRadius(50)} className="mt-3 text-sm font-bold text-brand">
                    Expand to 50 mi
                  </button>
                )}
              </div>
            ) : (
              <>
                <div
                  ref={rail}
                  onScroll={listView ? undefined : onRailScroll}
                  className={
                    listView
                      ? "space-y-3 px-5 pb-2 pt-1"
                      : "relative flex snap-x snap-mandatory gap-3 overflow-x-auto scroll-smooth px-5 pb-2 pt-1 [scrollbar-width:none]"
                  }
                >
                  {offers.map((j) => (
                    <RadarJobCard
                      key={j.id}
                      job={j}
                      fullWidth={listView}
                      conflict={hasConflict(j)}
                      selected={j.id === selectedId}
                      accepting={acceptingId === j.id}
                      onSelect={() => {
                        setSelectedId(j.id);
                        if (!listView) scrollToCard(j.id);
                      }}
                      onDetails={() => {
                        setSelectedId(j.id);
                        setDetailsId(j.id);
                      }}
                      onAccept={() => accept(j)}
                    />
                  ))}
                </div>
                {offers.length > 1 && (
                  <div className="mt-1 flex items-center justify-center gap-1.5" aria-hidden>
                    {offers.map((j, i) => (
                      <span
                        key={j.id}
                        className={clsx("h-1.5 rounded-full transition-all", i === selectedIdx ? "w-5 bg-brand" : "w-1.5 bg-line")}
                      />
                    ))}
                  </div>
                )}
                {beyond.length > 0 && radius < 50 && (
                  <div className="px-5 pt-3">
                    <button
                      onClick={() => setRadius(50)}
                      className="w-full rounded-2xl border border-dashed border-line py-2.5 text-sm font-semibold text-ink-3"
                    >
                      {beyond.length} more beyond {radius} mi · show
                    </button>
                  </div>
                )}
              </>
            )}
          </>
        )}
      </div>

      <JobDetailsSheet
        job={details}
        onClose={() => setDetailsId(null)}
        accepting={!!details && acceptingId === details.id}
        onAccept={() => details && accept(details)}
      />

      <Sheet
        open={!!clash}
        onClose={() => setClash(null)}
        title="You already have a clean then"
        footer={
          <Button size="lg" full variant="secondary" onClick={() => setClash(null)}>
            Back to offers
          </Button>
        }
      >
        <div className="space-y-3 text-[15px] text-ink-2">
          <p>{clash?.message}</p>
          <ClashingClean jobId={clash?.otherJobId ?? null} who="crew" onNavigate={() => setClash(null)} />
          <p className="text-sm text-ink-3">Nothing changed: the offer is still open for now.</p>
        </div>
      </Sheet>

      <Toast message={toast?.msg ?? null} tone={toast?.tone} onDone={clearToast} />
    </div>
  );
}
