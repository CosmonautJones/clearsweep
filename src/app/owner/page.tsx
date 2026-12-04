"use client";

import clsx from "clsx";
import { useMemo, useState } from "react";
import Link from "next/link";
import {
  ArrowRight,
  BadgeDollarSign,
  Building2,
  CalendarSync,
  CheckCircle2,
  CircleDollarSign,
  Gauge,
  HandCoins,
  Lightbulb,
  Navigation,
  PiggyBank,
  Route,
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
import { money } from "@/lib/format";
import { opsErrorMessage, recurringResult } from "@/lib/ops";
import { DEFAULT_CENTER } from "@/lib/geo";
import type { JobStatus } from "@/lib/types";

type MapView = "active" | "open" | "done" | "all";
/** The map opens on what still needs doing; finished cleans are one tap away. */
const MAP_VIEWS: { id: MapView; label: string }[] = [
  { id: "active", label: "Upcoming & active" },
  { id: "open", label: "Needs a cleaner" },
  { id: "done", label: "Completed" },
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
  const [sel, setSel] = useState<string | null>(null);
  const [mapView, setMapView] = useState<MapView>("active");

  const hub = hubs?.find((h) => h.active) ?? hubs?.[0] ?? null;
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

      {/* Money */}
      <div className="grid grid-cols-2 gap-2.5 md:grid-cols-3">
        <KpiTile tone="brand" label="Completed revenue" icon={CircleDollarSign} value={money(data.revenue_completed)} sub="Approved walk-throughs" />
        <KpiTile tone="dark" label="Business take" icon={PiggyBank} value={money(take)} sub={margin != null ? `${margin}% after cleaner pay` : "Revenue − payouts"} />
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
                mapView === v.id ? "border-ink bg-ink text-white" : "border-line bg-white text-ink-2",
              )}
            >
              {v.label}
              <span className={clsx("tabular-nums", mapView === v.id ? "text-white/70" : "text-ink-3")}>{mapCounts[v.id]}</span>
            </button>
          ))}
        </div>
        <div className="relative">
          <JobMap
            center={center}
            radiusMiles={radius}
            pins={pins}
            selectedId={sel}
            onSelect={(id) => setSel((s) => (s === id ? null : id))}
            homeLabel={hub ? `the ${hub.name} hub` : "the map's center"}
            controlsBottom={selected ? 96 : 12}
            className="h-72 md:h-96"
          />
          {pins.length === 0 && (
            <p className="pointer-events-none absolute inset-x-6 top-1/2 z-[400] -translate-y-1/2 rounded-2xl bg-white/95 p-3 text-center text-sm font-semibold text-ink-2 shadow-lg">
              {mapView === "open" ? "No cleans are waiting for a cleaner." : mapView === "active" ? "No upcoming or active cleans right now." : "Nothing to show yet."}
            </p>
          )}
          {selected && (
            <div className="absolute inset-x-3 bottom-3 z-[400] flex items-center gap-3 rounded-2xl bg-white p-3 shadow-2xl animate-fade-in">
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
          <span className="flex items-center gap-1.5"><span className="h-3 w-5 rounded-full border border-line bg-white" /> Needs a cleaner / done</span>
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
