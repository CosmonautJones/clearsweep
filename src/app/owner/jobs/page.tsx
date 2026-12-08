"use client";

import { Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { usePathname, useSearchParams } from "next/navigation";
import clsx from "clsx";
import { ChevronRight, ClipboardList, Download, Route, SearchX, UserRound } from "lucide-react";
import { downloadCsv } from "@/lib/csv";
import { Button, EmptyState, ErrorNote, PageLoader, StatusBadge } from "@/components/ui";
import { LoadMore } from "@/components/ui/LoadMore";
import { JobDetailSheet } from "@/components/owner/JobDetailSheet";
import { JobDates, JobSearch, usePressedInView } from "@/components/owner/JobsFilters";
import { STATUS_ORDER } from "@/components/owner/OwnerUI";
import { useOwnerJob, useOwnerJobs, type OwnerJobRow } from "@/components/owner/jobsData";
import { BOOKING_LABEL, money, STATUS_LABEL, windowLabel } from "@/lib/format";
import {
  DEFAULT_FILTER,
  PAGE_SIZE,
  activeFilterCount,
  filterQuery,
  parseFilter,
  rangeLabel,
  resultCount,
  tabTotals,
  type JobsFilter,
  type JobsTab,
} from "@/lib/jobsList";
import { arrivedByHistory, readListPosition, saveListPosition } from "@/lib/navKind";
import { IS_LIVE } from "@/lib/mode";

export default function OwnerJobsPage() {
  // useSearchParams needs a Suspense boundary in a statically rendered page.
  return (
    <Suspense fallback={<PageLoader />}>
      <OwnerJobs />
    </Suspense>
  );
}

const first = (name?: string | null) => (name ?? "").split(" · ")[0].trim();

function OwnerJobs() {
  const params = useSearchParams();
  const pathname = usePathname();
  // The filter lives in the address (?status=…&q=…&range=…), so Back and a shared link restore it.
  const query = params.toString();
  const filter = useMemo(() => parseFilter(new URLSearchParams(query)), [query]);
  const key = filterQuery(filter);
  const setFilter = useCallback(
    (change: Partial<JobsFilter>) => {
      const now = new URLSearchParams(window.location.search);
      const next = filterQuery({ ...parseFilter(now), ...change }, now);
      // Replace, not push: Back leaves the screen instead of stepping through every keystroke.
      if (next !== window.location.search) window.history.replaceState(null, "", pathname + next);
    },
    [pathname],
  );

  // Back / Forward / reload: load as far as the list was loaded and put the scroll where it was.
  // Decided when the first load starts (see arrivedByHistory for why not while rendering).
  const restore = useRef<{ key: string; count: number; y: number } | null | undefined>(undefined);
  const restoreCount = useCallback(() => {
    if (restore.current === undefined) restore.current = arrivedByHistory() ? readListPosition("owner-jobs", key) : null;
    return restore.current?.count;
  }, [key]);
  const { rows, summary, hasMore, phase, error, loadMore, refresh } = useOwnerJobs(filter, restoreCount);
  const restored = useRef(false);
  useLayoutEffect(() => {
    if (restored.current || phase === "loading") return;
    restored.current = true;
    const r = restore.current;
    if (r && r.key === key) window.scrollTo(0, r.y);
  }, [phase, key]);
  useEffect(() => {
    if (!restored.current || phase === "loading") return;
    const save = () => saveListPosition("owner-jobs", { key, count: rows.length, y: Math.round(window.scrollY) });
    let t: ReturnType<typeof setTimeout> | null = null;
    const onScroll = () => {
      if (t) return;
      t = setTimeout(() => {
        t = null;
        save();
      }, 150);
    };
    save();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      window.removeEventListener("scroll", onScroll);
      if (t) clearTimeout(t);
    };
  }, [key, rows.length, phase]);

  // The open job. Notifications deep-link to /owner/jobs?job=<id>: open that job's sheet.
  const linked = params.get("job");
  const [openId, setOpenId] = useState<string | null>(linked);
  useEffect(() => {
    if (linked) setOpenId(linked);
  }, [linked]);
  const { job: open, missing, reload: reloadOpen } = useOwnerJob(openId, rows.find((j) => j.id === openId));
  const close = () => {
    setOpenId(null);
    // Drop the parameter so a refresh doesn't reopen it and the same link works again later.
    if (linked) {
      const rest = new URLSearchParams(window.location.search);
      rest.delete("job");
      const s = rest.toString();
      window.history.replaceState(null, "", pathname + (s ? `?${s}` : ""));
    }
  };

  const loading = phase === "loading";
  const total = summary[filter.tab]?.count ?? 0;
  const totals = tabTotals(summary, filter.tab);
  const filtersOn = activeFilterCount(filter);
  const tabs: { id: JobsTab; label: string }[] = [
    { id: "all", label: "All" },
    { id: "active", label: "Active" },
    // A status shows once it has jobs (or is the one selected, so the pressed tab never disappears).
    ...STATUS_ORDER.filter((s) => summary[s]?.count || filter.tab === s).map((s) => ({ id: s as JobsTab, label: STATUS_LABEL[s] })),
  ];
  const tabStrip = usePressedInView(`${filter.tab}|${tabs.length}`);
  const noneAtAll = !loading && !error && rows.length === 0 && filtersOn === 0;

  return (
    <div className="space-y-3">
      <div className="flex items-end justify-between gap-2 pt-1">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-brand">BrightClean · Owner</p>
          <h1 className="text-[26px] font-black leading-tight tracking-tight">All jobs</h1>
        </div>
        {rows.length > 0 && (
          <Button
            variant="secondary"
            size="sm"
            onClick={() =>
              downloadCsv(
                `clearsweep-jobs-${new Date().toISOString().slice(0, 10)}.csv`,
                ["Date", "Customer", "Crew", "Status", "Type", "Tier", "Address", "Price", "Deposit", "Crew Payout", "Business Take", "Tip", "Distance (mi)"],
                rows.map((j) => [
                  j.scheduled_window.slice(0, 16),
                  j.customer_name ?? "",
                  j.crew_name ?? "",
                  j.status,
                  j.booking_type,
                  j.service_tier,
                  j.address,
                  Number(j.estimated_price || 0).toFixed(2),
                  Number(j.deposit_amount || 0).toFixed(2),
                  Number(j.crew_payout || 0).toFixed(2),
                  (Number(j.estimated_price || 0) - Number(j.crew_payout || 0)).toFixed(2),
                  Number(j.tip_amount || 0).toFixed(2),
                  j.distance_miles ?? "",
                ]),
              )
            }
          >
            <Download className="h-4 w-4" /> Export CSV
          </Button>
        )}
      </div>
      {linked && openId === linked && missing && (
        <p role="status" className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900">
          That clean isn&apos;t in your list any more. It may have been removed.
        </p>
      )}

      <JobSearch value={filter.q} onChange={(q) => setFilter({ q })} />
      <JobDates filter={filter} onChange={setFilter} />

      <div ref={tabStrip} role="group" aria-label="Status" className="relative -mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
        {tabs.map((t) => {
          const on = filter.tab === t.id;
          return (
            <button
              key={t.id}
              onClick={() => setFilter({ tab: t.id })}
              aria-pressed={on}
              className={clsx(
                "flex h-9 shrink-0 items-center gap-1.5 rounded-full border px-3 text-xs font-bold",
                on ? "border-ink bg-ink text-on-ink" : "border-line bg-card text-ink-2",
              )}
            >
              {t.label}
              <span className={clsx("rounded-full px-1.5 tabular-nums", on ? "bg-on-ink/20" : "bg-surface-2")}>{(summary[t.id]?.count ?? 0).toLocaleString("en-US")}</span>
            </button>
          );
        })}
      </div>

      {(rows.length > 0 || (loading && total > 0)) && (
        <div className={clsx("grid grid-cols-3 gap-2 rounded-2xl bg-hero p-3 text-white transition-opacity", loading && "opacity-60")}>
          <Sum label="Value" value={money(Math.round(totals.value))} />
          <Sum label="Crew payouts" value={money(Math.round(totals.payouts))} />
          <Sum label="Business take" value={money(Math.round(totals.take))} />
        </div>
      )}

      <div className="flex min-h-9 items-center justify-between gap-3 px-1">
        <p role="status" className="min-w-0 text-[13px] font-semibold text-ink-2">
          {loading ? (
            "Loading jobs…"
          ) : (
            <>
              {resultCount(rows.length, total)}
            </>
          )}
        </p>
        {filtersOn > 0 && (
          <button type="button" onClick={() => setFilter(DEFAULT_FILTER)} className="-mr-2 flex h-9 shrink-0 items-center rounded-full px-2 text-[13px] font-bold text-brand hover:bg-brand-soft/60">
            Clear filters
          </button>
        )}
      </div>

      {error && (
        <div className="space-y-2">
          <ErrorNote>{rows.length ? `Couldn't refresh the list: ${error}` : error}</ErrorNote>
          <Button variant="secondary" full onClick={() => (rows.length && hasMore ? loadMore() : void refresh())}>
            Try again
          </Button>
        </div>
      )}

      {loading ? (
        <Skeletons />
      ) : rows.length === 0 ? (
        error ? null : noneAtAll ? (
          <EmptyState icon={<ClipboardList className="h-10 w-10" />} title="No jobs yet" body={IS_LIVE ? "Bookings show up here as soon as a customer makes one." : "Bookings show up here. Reset the demo data to bring the sample jobs back."} />
        ) : (
          <EmptyState
            icon={<SearchX className="h-10 w-10" />}
            title="No jobs match"
            body={emptyReason(filter)}
            action={
              <Button variant="secondary" onClick={() => setFilter(DEFAULT_FILTER)}>
                Clear filters
              </Button>
            }
          />
        )
      ) : (
        <>
          <ul className="space-y-2">
            {rows.map((j) => (
              <JobRow key={j.id} job={j} onOpen={setOpenId} />
            ))}
          </ul>
          {hasMore ? (
            <LoadMore onMore={loadMore} loading={phase === "more"} label={`Load ${Math.min(PAGE_SIZE, Math.max(1, total - rows.length))} more`} />
          ) : (
            rows.length > PAGE_SIZE && <p className="pt-1 text-center text-xs text-ink-3">That&apos;s all {rows.length.toLocaleString("en-US")}.</p>
          )}
        </>
      )}

      <JobDetailSheet
        job={open}
        customer={open?.customer_name ?? undefined}
        crew={open?.crew_id ? (open.crew_name ?? undefined) : undefined}
        onClose={close}
        onChanged={() => {
          void reloadOpen();
          void refresh();
        }}
      />
    </div>
  );
}

function emptyReason(f: JobsFilter): string {
  const parts = [
    f.q.trim() ? `“${f.q.trim()}”` : null,
    f.tab !== "all" ? (f.tab === "active" ? "active" : STATUS_LABEL[f.tab]) : null,
    f.range === "custom" ? rangeLabel(f).replace(/^(From|Until)/, (m) => m.toLowerCase()) : f.range !== "all" ? rangeLabel(f).toLowerCase() : null,
  ].filter(Boolean);
  return parts.length ? `Nothing for ${parts.join(" · ")}. Try a wider date range or a different search.` : "Try another filter.";
}

function JobRow({ job: j, onOpen }: { job: OwnerJobRow; onOpen: (id: string) => void }) {
  const take = j.estimated_price - j.crew_payout;
  return (
    <li>
      <button
        onClick={() => onOpen(j.id)}
        className="w-full rounded-2xl border border-line/60 bg-card p-3.5 text-left shadow-card transition hover:border-line active:scale-[0.99]"
      >
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate font-extrabold">{j.customer_name ?? "Customer"}</p>
            <p className="truncate text-xs text-ink-3">{BOOKING_LABEL[j.booking_type] ?? j.booking_type}</p>
            {/* Own line so the schedule never gets truncated away behind the booking label. */}
            <p className="text-xs font-semibold text-ink-2">{windowLabel(j.scheduled_window)}</p>
          </div>
          <div className="shrink-0 text-right">
            <p className="text-lg font-black tabular-nums leading-none">{money(j.estimated_price)}</p>
            <p className="mt-1 text-[11px] text-ink-3">deposit {money(j.deposit_amount)}</p>
          </div>
        </div>
        {/* The chevron sits outside the wrapping group, so a long line can't push it onto a row of its own. */}
        <div className="mt-2.5 flex items-center gap-2 text-xs">
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          <StatusBadge status={j.status} />
          {j.crew_id && first(j.crew_name) && (
            <span className="flex min-w-0 items-center gap-1 text-ink-2">
              <UserRound aria-hidden className="h-3.5 w-3.5 shrink-0 text-ink-3" />
              <span className="truncate">{first(j.crew_name)}</span>
            </span>
          )}
          <span className="text-ink-2">
            Crew <b className="tabular-nums">{money(j.crew_payout)}</b>
          </span>
          <span className="text-ink-2">
            Take <b className="tabular-nums text-brand">{money(Math.round(take * 100) / 100)}</b>
          </span>
          {j.distance_miles != null && (
            <span className="flex items-center gap-1 text-ink-3">
              <Route className="h-3.5 w-3.5" /> {j.distance_miles} mi
              {j.travel_fee > 0 ? ` · ${money(j.travel_fee)} travel` : ""}
            </span>
          )}
          </div>
          <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
        </div>
      </button>
    </li>
  );
}

/** Six placeholder cards the height of a real row, so the page doesn't jump when the jobs arrive. */
function Skeletons() {
  return (
    <div role="status" className="space-y-2">
      <span className="sr-only">Loading jobs</span>
      {Array.from({ length: 6 }, (_, i) => (
        <div key={i} aria-hidden className="animate-pulse rounded-2xl border border-line/60 bg-card p-3.5 shadow-card">
          <div className="flex items-start gap-2">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="h-4 w-2/5 rounded bg-surface-2" />
              <div className="h-3 w-1/3 rounded bg-surface-2" />
              <div className="h-3 w-1/2 rounded bg-surface-2" />
            </div>
            <div className="h-5 w-14 rounded bg-surface-2" />
          </div>
          <div className="mt-3 flex gap-3">
            <div className="h-6 w-28 rounded-full bg-surface-2" />
            <div className="h-6 w-16 rounded bg-surface-2" />
          </div>
        </div>
      ))}
    </div>
  );
}

function Sum({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      {/* One line each even at 320px, so the three figures stay on the same baseline. */}
      <p className="whitespace-nowrap text-[10px] font-bold uppercase tracking-wider text-white/70 max-[359px]:text-[9px] max-[359px]:tracking-normal">{label}</p>
      <p className="truncate text-base font-black tabular-nums">{value}</p>
    </div>
  );
}
