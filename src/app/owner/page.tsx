"use client";

import clsx from "clsx";
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import {
  AlertTriangle,
  ArrowRight,
  BadgeDollarSign,
  Building2,
  CalendarRange,
  CalendarSync,
  CheckCircle2,
  CircleDollarSign,
  Gauge,
  HandCoins,
  Lightbulb,
  Navigation,
  PiggyBank,
  Route,
  Server,
  UserPlus,
  Users,
  Wallet,
} from "lucide-react";
import { JobMap } from "@/components/map/JobMap";
import { Button, ErrorNote, PageLoader, StatusBadge } from "@/components/ui";
import { KpiTile, Panel, StatusStack } from "@/components/owner/OwnerUI";
import { FirstSteps } from "@/components/owner/FirstSteps";
import { UnpaidBalances } from "@/components/owner/UnpaidBalances";
import { CancelFees, RatingsPanel } from "@/components/owner/FeesAndRatings";
import { hubRadius, nextHubInsight, useHubs, useOverview, useRateCard } from "@/components/owner/data";
import { opsRpc } from "@/components/ops/rpc";
import { supabase } from "@/lib/supabase";
import { money, windowLabel } from "@/lib/format";
import { isNotSetUp, opsErrorMessage, recurringResult } from "@/lib/ops";
import { attentionCount, attentionList, attentionRows, type AttentionJob } from "@/lib/attention";
import { DEFAULT_CENTER } from "@/lib/geo";
import { IS_LIVE } from "@/lib/mode";
import { usePaymentsMode } from "@/lib/payments/usePaymentsMode";
import type { JobStatus } from "@/lib/types";

type PeriodId = "week" | "30d" | "all";
interface OverviewInsights {
  period_revenue: number;
  period_payouts: number;
  period_tips: number;
  period_completed: number;
  unassigned_24h: AttentionJob[];
  late_starts: AttentionJob[];
  late_start_count: number;
  missed_unfilled: AttentionJob[];
  missed_unfilled_count: number;
  pending_scope_count: number;
  touch_up_count: number;
}
function isoDate(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function periodDates(p: PeriodId): { p_from: string | null; p_to: string | null } {
  const now = new Date();
  if (p === "all") return { p_from: null, p_to: null };
  if (p === "week") {
    const mon = new Date(now);
    mon.setHours(0, 0, 0, 0);
    mon.setDate(mon.getDate() - ((mon.getDay() + 6) % 7));
    return { p_from: isoDate(mon), p_to: isoDate(now) };
  }
  const d = new Date(now);
  d.setDate(d.getDate() - 29);
  return { p_from: isoDate(d), p_to: isoDate(now) };
}

type MapView = "active" | "open" | "done" | "all";
/** The map opens on what still needs doing; finished cleans are one tap away. */
const MAP_VIEWS: { id: MapView; label: string }[] = [
  { id: "active", label: "Upcoming & active" },
  { id: "open", label: "Needs a cleaner" },
  { id: "done", label: "Completed (past year)" },
  { id: "all", label: "All" },
];
function inMapView(status: JobStatus, view: MapView): boolean {
  if (view === "all") return true;
  if (view === "done") return status === "completed";
  if (view === "open") return status === "open";
  return status !== "completed" && status !== "cancelled";
}

const ASSIGNED: JobStatus[] = ["accepted", "in_progress", "scope_adjustment_pending", "pending_review", "touch_up"];

export default function OwnerOverview() {
  const { data, error, loading, reload } = useOverview();
  const { hubs } = useHubs();
  const { rate } = useRateCard();
  const paymentsMode = usePaymentsMode();
  const [sel, setSel] = useState<string | null>(null);
  const [mapView, setMapView] = useState<MapView>("active");
  const [period, setPeriod] = useState<PeriodId>("30d");
  const [insights, setInsights] = useState<OverviewInsights | null>(null);

  const loadInsights = useCallback(async () => {
    const { p_from, p_to } = periodDates(period);
    const { data: res, error: e } = await supabase().rpc("owner_overview_insights", { p_from, p_to });
    if (e) {
      if (isNotSetUp(e)) setInsights(null);
      return;
    }
    if (res && typeof res === "object") {
      const r = res as Record<string, unknown>;
      setInsights({
        period_revenue: Number(r.period_revenue) || 0,
        period_payouts: Number(r.period_payouts) || 0,
        period_tips: Number(r.period_tips) || 0,
        period_completed: Number(r.period_completed) || 0,
        unassigned_24h: attentionList(r.unassigned_24h),
        late_starts: attentionList(r.late_starts),
        late_start_count: attentionCount(r.late_start_count, attentionList(r.late_starts)),
        missed_unfilled: attentionList(r.missed_unfilled),
        missed_unfilled_count: attentionCount(r.missed_unfilled_count, attentionList(r.missed_unfilled)),
        pending_scope_count: Number(r.pending_scope_count) || 0,
        touch_up_count: Number(r.touch_up_count) || 0,
      });
    }
  }, [period]);

  useEffect(() => {
    void loadInsights();
  }, [loadInsights, data]);

  const activeHubs = useMemo(() => (hubs ?? []).filter((h) => h.active), [hubs]);
  const mapHubs = useMemo(
    () =>
      activeHubs.map((h) => ({
        lat: h.lat,
        lng: h.lng,
        label: h.name,
        freeRadiusMiles: hubRadius(h, rate),
      })),
    [activeHubs, rate],
  );
  const hub = activeHubs[0] ?? hubs?.[0] ?? null;
  const center: [number, number] = hub ? [hub.lat, hub.lng] : DEFAULT_CENTER;
  const radius = hubRadius(hub, rate);

  const pins = useMemo(
    () =>
      (data?.demand ?? [])
        // The id keeps the point's place in the full list, so a selection survives a filter change.
        .map((d, i) => ({
          id: `d-${i}`,
          lat: d.lat,
          lng: d.lng,
          label: money(Math.round(d.value)),
          active: ASSIGNED.includes(d.status),
          status: d.status,
        }))
        .filter((p) => inMapView(p.status, mapView)),
    [data, mapView],
  );
  const mapCounts = useMemo(() => {
    const out: Record<MapView, number> = { active: 0, open: 0, done: 0, all: 0 };
    for (const d of data?.demand ?? []) for (const v of MAP_VIEWS) if (inMapView(d.status, v.id)) out[v.id] += 1;
    return out;
  }, [data]);
  const insight = useMemo(() => (data && hubs ? nextHubInsight(data.demand, hubs, rate) : null), [data, hubs, rate]);
  const selectedPoint = sel ? data?.demand[Number(sel.slice(2))] : null;
  const selected = selectedPoint && inMapView(selectedPoint.status, mapView) ? selectedPoint : null;

  if (loading) return <PageLoader />;
  if (!data)
    return (
      <div className="space-y-3 pt-6">
        <ErrorNote>{error ?? "Couldn't load the overview"}</ErrorNote>
        <Button variant="secondary" full onClick={reload}>
          Try again
        </Button>
      </div>
    );

  const take = Math.round((data.revenue_completed - data.cleaner_payouts) * 100) / 100;
  const margin = data.revenue_completed > 0 ? Math.round((take / data.revenue_completed) * 100) : null;
  const totalJobs = Object.values(data.by_status).reduce((a, b) => a + (b ?? 0), 0);

  return (
    <div className="space-y-4">
      <div className="pt-1">
        <p className="text-xs font-bold uppercase tracking-wider text-brand">BrightClean · Owner</p>
        <h1 className="text-[26px] font-black leading-tight tracking-tight">Business overview</h1>
        <p className="text-sm text-ink-3">
          {/* The figures refresh by themselves (realtime). It used to say "live", which on the demo read as "the live site". */}
          {totalJobs.toLocaleString("en-US")} job{totalJobs === 1 ? "" : "s"}{hubs ? ` · ${hubs.filter((h) => h.active).length} active hub${hubs.filter((h) => h.active).length === 1 ? "" : "s"}` : ""} · updates automatically
        </p>
      </div>
      <ErrorNote>{error}</ErrorNote>

      {/* Guidance for a business with no jobs yet; gone once the first one exists. */}
      {hubs && <FirstSteps totalJobs={totalJobs} rate={rate} hub={hub} />}

      {/* Urgent operational attention */}
      {insights &&
        (insights.unassigned_24h.length > 0 ||
          insights.late_start_count > 0 ||
          insights.missed_unfilled_count > 0 ||
          insights.pending_scope_count > 0 ||
          insights.touch_up_count > 0) && (
        <section className="rounded-2xl border-2 border-amber-300 bg-amber-50/70 p-4 dark:border-amber-500/40 dark:bg-amber-950/30">
          <div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-wider text-amber-900 dark:text-amber-300">
            <AlertTriangle className="h-4 w-4 shrink-0" /> Needs attention now
          </div>
          <div className="mt-2 space-y-2">
            {attentionRows(insights).map((row) => (
              <Link
                key={`${row.kind}-${row.job.id}`}
                href={`/owner/jobs?job=${row.job.id}`}
                className="flex items-center justify-between gap-2 rounded-xl bg-card px-3 py-2 text-sm shadow-sm hover:bg-surface-2"
              >
                <div className="min-w-0">
                  <p className={clsx("truncate font-bold", row.kind === "unassigned_soon" ? "text-ink" : "text-danger")}>{row.title}</p>
                  <p className="truncate text-xs text-ink-3">
                    {windowLabel(row.job.scheduled_window)} · {row.job.address}
                  </p>
                </div>
                <span className="shrink-0 text-xs font-bold text-brand">{row.action}</span>
              </Link>
            ))}
            <div className="flex flex-wrap gap-2">
              {insights.late_start_count > 0 && (
                <Link
                  href="/owner/jobs?status=accepted"
                  className="inline-flex items-center gap-1 rounded-full bg-card px-3 py-1.5 text-xs font-bold text-ink shadow-sm hover:bg-surface-2"
                >
                  {insights.late_start_count} booked clean{insights.late_start_count === 1 ? "" : "s"} not started →
                </Link>
              )}
              {insights.missed_unfilled_count > 0 && (
                <Link
                  href="/owner/jobs?status=open"
                  className="inline-flex items-center gap-1 rounded-full bg-card px-3 py-1.5 text-xs font-bold text-ink shadow-sm hover:bg-surface-2"
                >
                  {insights.missed_unfilled_count} missed with no cleaner →
                </Link>
              )}
              {insights.pending_scope_count > 0 && (
                <Link
                  href="/owner/jobs?status=scope_adjustment_pending"
                  className="inline-flex items-center gap-1 rounded-full bg-card px-3 py-1.5 text-xs font-bold text-ink shadow-sm hover:bg-surface-2"
                >
                  {insights.pending_scope_count} pending scope change{insights.pending_scope_count === 1 ? "" : "s"} →
                </Link>
              )}
              {insights.touch_up_count > 0 && (
                <Link
                  href="/owner/jobs?status=touch_up"
                  className="inline-flex items-center gap-1 rounded-full bg-card px-3 py-1.5 text-xs font-bold text-ink shadow-sm hover:bg-surface-2"
                >
                  {insights.touch_up_count} touch-up{insights.touch_up_count === 1 ? "" : "s"} in progress →
                </Link>
              )}
            </div>
          </div>
        </section>
      )}

      {/* Period revenue strip */}
      {insights && (
        <Panel
          title={
            <span className="flex items-center gap-1.5">
              <CalendarRange className="h-4 w-4 text-brand" /> Period summary
            </span>
          }
          action={
            <div role="group" aria-label="Revenue period" className="flex gap-1">
              {(
                [
                  { id: "week", label: "This week" },
                  { id: "30d", label: "30 days" },
                  { id: "all", label: "All time" },
                ] as { id: PeriodId; label: string }[]
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={period === opt.id}
                  onClick={() => setPeriod(opt.id)}
                  className={clsx(
                    "rounded-full border px-2.5 py-1 text-[11px] font-bold transition",
                    period === opt.id ? "border-ink bg-ink text-on-ink" : "border-line bg-surface text-ink-2 hover:bg-surface-2",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          }
        >
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <div className="rounded-xl bg-surface p-2.5">
              <p className="text-[11px] font-semibold text-ink-3">Revenue</p>
              <p className="text-base font-black tabular-nums">{money(insights.period_revenue)}</p>
              <p className="text-[11px] text-ink-3">{insights.period_completed} completed</p>
            </div>
            <div className="rounded-xl bg-surface p-2.5">
              <p className="text-[11px] font-semibold text-ink-3">Business take</p>
              <p className="text-base font-black tabular-nums text-brand">
                {money(Math.round((insights.period_revenue - insights.period_payouts) * 100) / 100)}
              </p>
            </div>
            <div className="rounded-xl bg-surface p-2.5">
              <p className="text-[11px] font-semibold text-ink-3">Crew payouts</p>
              <p className="text-base font-bold tabular-nums">{money(insights.period_payouts)}</p>
            </div>
            <div className="rounded-xl bg-surface p-2.5">
              <p className="text-[11px] font-semibold text-ink-3">Crew tips</p>
              <p className="text-base font-bold tabular-nums">{money(insights.period_tips)}</p>
            </div>
          </div>
        </Panel>
      )}

      {/* Money */}
      <div className="grid grid-cols-2 gap-2.5 md:grid-cols-3">
        <KpiTile tone="brand" label="Revenue, all time" icon={CircleDollarSign} value={money(data.revenue_completed)} sub="Approved walk-throughs" />
        <KpiTile tone="dark" label="Business take, all time" icon={PiggyBank} value={money(take)} sub={margin != null ? `${margin}% after cleaner pay` : "Revenue − payouts"} />
        <KpiTile label="Cleaner payouts" icon={HandCoins} value={money(data.cleaner_payouts)} sub="On completed jobs" />
        <KpiTile label="Deposits held" icon={Wallet} value={money(data.deposits_held)} sub="Upcoming & active" />
        <KpiTile label="Pipeline value" icon={BadgeDollarSign} value={money(data.pipeline_value)} sub="Not yet completed" />
        <KpiTile label="Travel fees" icon={Route} value={money(data.travel_fees)} sub="All non-cancelled jobs" />
      </div>

      <UnpaidBalances reported={data.unpaid} detached={data.detached} forfeits={data.forfeits} onChanged={reload} />
      <CancelFees fees={data.cancelFees} onChanged={reload} />
      <RatingsPanel ratings={data.ratings} tips30d={data.tips30d} />

      {/* Clients + reach */}
      <div className="grid grid-cols-2 gap-2.5 md:grid-cols-4">
        <KpiTile label="Plan members" icon={Users} value={data.subscribers} sub="Active subscriptions" />
        <KpiTile label="New clients" icon={UserPlus} value={data.new_clients_pending_baseline} sub="Baseline pending" />
        <KpiTile label="Avg distance" icon={Gauge} value={data.avg_distance_miles != null ? `${data.avg_distance_miles} mi` : "—"} sub="From nearest hub" />
        <KpiTile label="Outside radius" icon={Navigation} value={data.outside_free_radius} sub={`Jobs paying travel (> ${radius} mi)`} />
      </div>

      <Panel title="Jobs by status" action={<Link href="/owner/jobs" className="text-sm font-bold text-brand">All jobs</Link>}>
        <StatusStack counts={data.by_status} />
      </Panel>

      <RecurringNow />

      {/* Demand map */}
      <Panel className="overflow-hidden p-0!">
        <div className="flex items-center justify-between gap-2 px-4 pb-3 pt-4">
          <h2 className="text-[15px] font-extrabold">Where the demand is</h2>
          <span className="text-xs font-semibold text-ink-3">
            {hub ? `${hub.name} hub · ${radius} mi free` : hubs ? "No hub yet" : ""}
          </span>
        </div>
        <div role="group" aria-label="Cleans shown on the map" className="flex gap-2 overflow-x-auto px-4 pb-3 [scrollbar-width:none]">
          {MAP_VIEWS.map((v) => (
            <button
              key={v.id}
              type="button"
              aria-pressed={mapView === v.id}
              onClick={() => setMapView(v.id)}
              className={clsx(
                "flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-[13px] font-bold transition-colors",
                mapView === v.id ? "border-ink bg-ink text-on-ink" : "border-line bg-card text-ink-2",
              )}
            >
              {v.label}
              <span className={clsx("tabular-nums", mapView === v.id ? "text-on-ink/70" : "text-ink-3")}>{mapCounts[v.id]}</span>
            </button>
          ))}
        </div>
        <div className="relative">
          <JobMap
            center={center}
            radiusMiles={radius}
            hubs={mapHubs}
            pins={pins}
            selectedId={sel}
            onSelect={(id) => setSel((s) => (s === id ? null : id))}
            homeLabel={hub ? `the ${hub.name} hub` : "the map's center"}
            controlsBottom={selected ? 96 : 12}
            className="h-72 md:h-96"
          />
          {pins.length === 0 && (
            <p className="pointer-events-none absolute inset-x-6 top-1/2 z-[400] -translate-y-1/2 rounded-2xl bg-card/95 p-3 text-center text-sm font-semibold text-ink-2 shadow-lg">
              {mapView === "open" ? "No cleans are waiting for a cleaner." : mapView === "active" ? "No upcoming or active cleans right now." : "Nothing to show yet."}
            </p>
          )}
          {selected && (
            <div className="absolute inset-x-3 bottom-3 z-[400] flex items-center gap-3 rounded-2xl bg-card p-3 shadow-2xl animate-fade-in">
              <div className="min-w-0 flex-1">
                <p className="text-lg font-black tabular-nums">{money(selected.value)}</p>
                <p className="text-xs text-ink-3">
                  {selected.distance != null ? `${selected.distance} mi from hub` : "Distance unknown"}
                  {selected.distance != null && selected.distance > radius ? " · pays travel" : ""}
                </p>
              </div>
              <StatusBadge status={selected.status} />
            </div>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 px-4 py-3 text-xs text-ink-3">
          <span className="flex items-center gap-1.5"><span className="h-3 w-5 rounded-full border border-line bg-card" /> Needs a cleaner / done</span>
          <span className="flex items-center gap-1.5"><span className="h-3 w-5 rounded-full bg-ink" /> Crew assigned</span>
          <span className="flex items-center gap-1.5"><span className="h-3 w-3 rounded-full border-2 border-brand bg-brand-soft" /> Free radius</span>
        </div>
      </Panel>

      {/* Next hub insight */}
      <section className="overflow-hidden rounded-2xl border-2 border-brand/30 bg-brand-soft/50 p-4">
        <div className="flex items-start gap-3">
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand text-white">
            <Lightbulb className="h-5 w-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-bold uppercase tracking-wider text-brand-dark">Where to open the next hub</p>
            {insight ? (
              <>
                <p className="mt-1 text-[15px] font-bold leading-snug">
                  {insight.count} job{insight.count === 1 ? "" : "s"} averaging {insight.avgMiles} mi out near {insight.place} — a
                  hub there would remove ≈{money(insight.saved)} in travel fees.
                </p>
                <p className="mt-1 text-xs text-ink-2">
                  {money(insight.value)} of work in that cluster. Travel today ≈{money(insight.feesNow)} → ≈{money(insight.feesAfter)}{" "}
                  with a hub at its centre ({rate?.travel_free_miles ?? 10} mi free radius, {money(rate?.travel_per_mile ?? 2)}/mi).
                </p>
                <Link
                  href={`/owner/hubs?new=1&name=${encodeURIComponent(insight.place)}&lat=${insight.center[0].toFixed(5)}&lng=${insight.center[1].toFixed(5)}`}
                  className="mt-3 inline-flex max-w-full items-center gap-1.5 whitespace-nowrap rounded-full bg-brand px-4 py-2 text-sm font-bold text-white hover:bg-brand-dark"
                >
                  <Building2 className="h-4 w-4 shrink-0 max-[379px]:hidden" />
                  <span className="truncate">Plan a {insight.place} hub</span>
                  <ArrowRight className="h-4 w-4 shrink-0" />
                </Link>
              </>
            ) : (
              <p className="mt-1 text-[15px] font-semibold text-ink-2">
                Every current job is inside a hub&apos;s free radius — no travel fees to win back yet.
              </p>
            )}
          </div>
        </div>
      </section>

      {/* System health */}
      <Panel
        title={
          <span className="flex items-center gap-1.5">
            <Server className="h-4 w-4 text-brand" /> System status
          </span>
        }
      >
        <div className="grid grid-cols-3 gap-2 text-xs">
          <div className="rounded-xl bg-surface p-2.5">
            <p className="text-ink-3">Environment</p>
            <p className="mt-0.5 font-extrabold">{IS_LIVE ? "Live" : "Demo"}</p>
          </div>
          <div className="rounded-xl bg-surface p-2.5">
            <p className="text-ink-3">Payments</p>
            <p className="mt-0.5 font-extrabold capitalize">{paymentsMode}</p>
          </div>
          <div className="rounded-xl bg-surface p-2.5">
            <p className="text-ink-3">Web Push</p>
            <p className="mt-0.5 font-extrabold">{process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY ? "Configured" : "Off"}</p>
          </div>
        </div>
      </Panel>
    </div>
  );
}

/** Runs the recurring-visit scheduler on demand (it also runs by itself every day, mid-morning Detroit time). */
function RecurringNow() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async () => {
    setBusy(true);
    setResult(null);
    const { data, error } = await opsRpc<number>("generate_recurring_now");
    setBusy(false);
    setResult(error ? { ok: false, text: opsErrorMessage(error) } : { ok: true, text: recurringResult(data) });
  };
  return (
    <Panel title="Recurring visits">
      <p className="text-sm text-ink-2">
        Plan members&apos; next visits are booked automatically every morning. Run it now after a member picks their day or
        you add capacity.
      </p>
      <Button variant="dark" full className="mt-3 whitespace-nowrap px-3" loading={busy} onClick={run}>
        {!busy && <CalendarSync className="h-4 w-4 shrink-0" />} Schedule recurring visits now
      </Button>
      {result &&
        (result.ok ? (
          <p role="status" className="mt-3 flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-900">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" /> {result.text}
          </p>
        ) : (
          <div className="mt-3">
            <ErrorNote>{result.text}</ErrorNote>
          </div>
        ))}
    </Panel>
  );
}
