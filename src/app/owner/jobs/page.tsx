"use client";

import { Suspense, useEffect, useMemo, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import clsx from "clsx";
import { ChevronRight, ClipboardList, Route } from "lucide-react";
import { Button, EmptyState, ErrorNote, PageLoader, StatusBadge } from "@/components/ui";
import { JobDetailSheet } from "@/components/owner/JobDetailSheet";
import { STATUS_ORDER } from "@/components/owner/OwnerUI";
import { useAllJobs } from "@/components/owner/data";
import { BOOKING_LABEL, money, STATUS_LABEL, windowLabel } from "@/lib/format";
import type { JobStatus } from "@/lib/types";
import { IS_LIVE } from "@/lib/mode";

type Filter = "all" | "active" | JobStatus;
const ACTIVE: JobStatus[] = ["accepted", "in_progress", "scope_adjustment_pending", "pending_review", "touch_up"];

export default function OwnerJobsPage() {
  // useSearchParams needs a Suspense boundary in a statically rendered page.
  return (
    <Suspense fallback={<PageLoader />}>
      <OwnerJobs />
    </Suspense>
  );
}

function OwnerJobs() {
  const { jobs, people, error, loading, reload } = useAllJobs();
  const [filter, setFilter] = useState<Filter>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const router = useRouter();
  // Notifications deep-link to /owner/jobs?job=<id>: open that job's sheet.
  const linked = useSearchParams().get("job");
  useEffect(() => {
    if (linked) setOpenId(linked);
  }, [linked]);
  const close = () => {
    setOpenId(null);
    // Drop the parameter so a refresh doesn't reopen it and the same link works again later.
    if (linked) router.replace("/owner/jobs", { scroll: false });
  };

  const counts = useMemo(() => {
    const c: Partial<Record<Filter, number>> = { all: jobs?.length ?? 0, active: 0 };
    for (const j of jobs ?? []) {
      c[j.status] = (c[j.status] ?? 0) + 1;
      if (ACTIVE.includes(j.status)) c.active = (c.active ?? 0) + 1;
    }
    return c;
  }, [jobs]);

  const filters: { id: Filter; label: string }[] = [
    { id: "all", label: "All" },
    { id: "active", label: "Active" },
    ...STATUS_ORDER.filter((s) => counts[s]).map((s) => ({ id: s as Filter, label: STATUS_LABEL[s] })),
  ];

  const shown = useMemo(
    () =>
      (jobs ?? []).filter((j) => (filter === "all" ? true : filter === "active" ? ACTIVE.includes(j.status) : j.status === filter)),
    [jobs, filter],
  );
  const totals = useMemo(
    () =>
      shown
        .filter((j) => j.status !== "cancelled")
        .reduce(
          (a, j) => ({ total: a.total + j.estimated_price, payout: a.payout + j.crew_payout, deposit: a.deposit + j.deposit_amount }),
          { total: 0, payout: 0, deposit: 0 },
        ),
    [shown],
  );

  const open = jobs?.find((j) => j.id === openId) ?? null;

  if (loading) return <PageLoader />;
  if (!jobs)
    return (
      <div className="space-y-3 pt-6">
        <ErrorNote>{error ?? "Couldn't load jobs"}</ErrorNote>
        <Button variant="secondary" full onClick={reload}>
          Try again
        </Button>
      </div>
    );

  return (
    <div className="space-y-3">
      <div className="pt-1">
        <p className="text-xs font-bold uppercase tracking-wider text-brand">BrightClean · Owner</p>
        <h1 className="text-[26px] font-black leading-tight tracking-tight">All jobs</h1>
      </div>
      <ErrorNote>{error}</ErrorNote>
      {linked && openId === linked && !open && (
        <p role="status" className="rounded-xl bg-amber-50 px-3 py-2 text-sm text-amber-900">
          That clean isn&apos;t in your list any more. It may have been removed.
        </p>
      )}

      <div className="-mx-4 flex gap-1.5 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
        {filters.map((f) => (
          <button
            key={f.id}
            onClick={() => setFilter(f.id)}
            aria-pressed={filter === f.id}
            className={clsx(
              "flex shrink-0 items-center gap-1.5 rounded-full border px-3 py-1.5 text-xs font-bold",
              filter === f.id ? "border-ink bg-ink text-white" : "border-line bg-white text-ink-2",
            )}
          >
            {f.label}
            <span className={clsx("rounded-full px-1.5 tabular-nums", filter === f.id ? "bg-white/20" : "bg-surface-2")}>{counts[f.id] ?? 0}</span>
          </button>
        ))}
      </div>

      {shown.length > 0 && (
        <div className="grid grid-cols-3 gap-2 rounded-2xl bg-ink p-3 text-white">
          <Sum label="Value" value={money(Math.round(totals.total))} />
          <Sum label="Crew payouts" value={money(Math.round(totals.payout))} />
          <Sum label="Business take" value={money(Math.round(totals.total - totals.payout))} />
        </div>
      )}

      {shown.length === 0 ? (
        <EmptyState icon={<ClipboardList className="h-10 w-10" />} title="No jobs here" body={IS_LIVE ? "Try another filter." : "Try another filter, or reset the demo data."} />
      ) : (
        <ul className="space-y-2">
          {shown.map((j) => {
            const take = j.estimated_price - j.crew_payout;
            return (
              <li key={j.id}>
                <button
                  onClick={() => setOpenId(j.id)}
                  className="w-full rounded-2xl border border-line/60 bg-white p-3.5 text-left shadow-card transition hover:border-line active:scale-[0.99]"
                >
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-extrabold">{people[j.customer_id]?.full_name ?? "Customer"}</p>
                      <p className="truncate text-xs text-ink-3">{BOOKING_LABEL[j.booking_type] ?? j.booking_type}</p>
                      {/* Own line so the schedule never gets truncated away behind the booking label. */}
                      <p className="text-xs font-semibold text-ink-2">{windowLabel(j.scheduled_window)}</p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="text-lg font-black tabular-nums leading-none">{money(j.estimated_price)}</p>
                      <p className="mt-1 text-[11px] text-ink-3">deposit {money(j.deposit_amount)}</p>
                    </div>
                  </div>
                  <div className="mt-2.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                    <StatusBadge status={j.status} />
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
                    <ChevronRight className="ml-auto h-4 w-4 text-ink-3" />
                  </div>
                </button>
              </li>
            );
          })}
        </ul>
      )}

      <JobDetailSheet
        job={open}
        customer={open ? people[open.customer_id]?.full_name : undefined}
        crew={open?.crew_id ? people[open.crew_id]?.full_name : undefined}
        onClose={close}
        onChanged={reload}
      />
    </div>
  );
}

function Sum({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="text-[10px] font-bold uppercase tracking-wider text-white/70">{label}</p>
      <p className="text-base font-black tabular-nums">{value}</p>
    </div>
  );
}
