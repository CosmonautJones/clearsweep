"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { CheckCircle2, CreditCard, Hourglass, Star, Wallet, Zap } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { LoadMore, moreLabel } from "@/components/ui/LoadMore";
import { PAGE_SIZE, visibleSlice } from "@/lib/jobsList";
import { CrewJobCard } from "@/components/crew/CrewJobCard";
import { Stat } from "@/components/crew/CrewUI";
import { cleanShareOf, earnedAt, earnedOf, fetchNames, normalizeJob, pagedCrewJob, payoutOf, tipOf, travelShareOf, type CrewPagedJob, type NameMap } from "@/components/crew/crewData";
import { usePagedRpc } from "@/components/usePagedRpc";
import { isNotSetUp } from "@/lib/ops";
import { earningsFromSummary, type EarningsSummary } from "@/lib/earnings";
import { supabase } from "@/lib/supabase";
import { useDebouncedCallback, useRealtime } from "@/lib/realtime";
import { errMsg, money } from "@/lib/format";
import { IS_DEMO } from "@/lib/mode";
import type { Job } from "@/lib/types";

/** Monday 00:00 local of the current week. */
function startOfWeek(d = new Date()) {
  const s = new Date(d);
  s.setHours(0, 0, 0, 0);
  s.setDate(s.getDate() - ((s.getDay() + 6) % 7));
  return s;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

export default function CrewEarningsPage() {
  const { session } = useAuth();
  const uid = session?.user.id;
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [names, setNames] = useState<NameMap>({});
  const [error, setError] = useState<string | null>(null);
  const [payOpen, setPayOpen] = useState(false);
  const [payState, setPayState] = useState<"idle" | "sending" | "sent">("idle");
  const [cashedOut, setCashedOut] = useState(0);
  // The totals use every completed job; the list below shows 30 at a time.
  const [pages, setPages] = useState(1);
  const [rating, setRating] = useState<{ average: number | null; count: number } | null>(null);

  // ---- 0.8.1: the sums come from the database, the completed list 30 at a time ----
  const key = uid ?? "";
  const [summary, setSummary] = useState<EarningsSummary | "missing" | null>(null);
  const donePaged = usePagedRpc<CrewPagedJob>("crew_jobs_page", { p_group: "completed" }, pagedCrewJob, { key, enabled: !!uid });
  const currentPaged = usePagedRpc<CrewPagedJob>("crew_jobs_page", { p_group: "current" }, pagedCrewJob, { key, limit: 100, enabled: !!uid });
  const loadSummary = useCallback(async () => {
    if (!uid) return;
    const { data, error: e } = await supabase().rpc("crew_earnings_summary");
    if (e) {
      if (isNotSetUp(e)) setSummary("missing");
      else setError(errMsg(e));
      return;
    }
    setSummary(earningsFromSummary(data));
  }, [uid]);
  useEffect(() => {
    void loadSummary();
  }, [loadSummary]);
  // An older database: read every finished job and add them up here, as before.
  const legacy = summary === "missing" || donePaged.state === "missing" || currentPaged.state === "missing";

  const load = useCallback(async () => {
    if (!uid || !legacy) return;
    const { data, error: e } = await supabase()
      .from("jobs")
      .select("*")
      .eq("crew_id", uid)
      .in("status", ["completed", "pending_review"])
      .order("updated_at", { ascending: false });
    if (e) {
      setError(errMsg(e));
      setJobs((j) => j ?? []);
      return;
    }
    const rows = ((data ?? []) as Job[]).map(normalizeJob);
    const n = await fetchNames(rows.map((j) => j.customer_id)).catch(() => ({}) as NameMap);
    setNames((prev) => ({ ...prev, ...n }));
    setJobs(rows);
    setError(null);
  }, [uid, legacy]);

  useEffect(() => {
    load();
  }, [load]);
  // 0.8: the cleaner's own stars (never the comments). A database without ratings shows no tile.
  useEffect(() => {
    if (!uid) return;
    let alive = true;
    supabase()
      .rpc("crew_rating_summary", { p_crew_id: null })
      .then(({ data, error: e }) => {
        if (!alive || e || !data) return;
        const d = data as { average?: unknown; count?: unknown };
        setRating({ average: d.average == null ? null : Number(d.average), count: Number(d.count) || 0 });
      });
    return () => {
      alive = false;
    };
  }, [uid, jobs, summary]);
  const refreshAll = useDebouncedCallback(() => {
    if (legacy) void load();
    else {
      void loadSummary();
      void donePaged.refresh();
      void currentPaged.refresh();
    }
  }, 300);
  useRealtime(uid ? [{ table: "jobs", filter: `crew_id=eq.${uid}` }] : [], refreshAll, [uid]);

  const fromJobs = useMemo(() => {
    const list = jobs ?? [];
    const completed = list
      .filter((j) => j.status === "completed")
      .sort((a, b) => (earnedAt(b) ?? "").localeCompare(earnedAt(a) ?? ""));
    const pendingJobs = list.filter((j) => j.status === "pending_review");
    const total = completed.reduce((s, j) => s + earnedOf(j), 0);
    const tips = completed.reduce((s, j) => s + tipOf(j), 0);
    const travel = completed.reduce((s, j) => s + travelShareOf(j), 0);
    const clean = completed.reduce((s, j) => s + cleanShareOf(j), 0);
    const weekStart = startOfWeek().getTime();
    const week = completed
      .filter((j) => {
        const t = earnedAt(j);
        return t && new Date(t).getTime() >= weekStart;
      })
      .reduce((s, j) => s + earnedOf(j), 0);
    const pending = pendingJobs.reduce((s, j) => s + payoutOf(j), 0);

    // Last 7 days (oldest → today) for the mini bar chart.
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const days = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(today);
      d.setDate(d.getDate() - (6 - i));
      return { d, total: 0 };
    });
    for (const j of completed) {
      const t = earnedAt(j);
      if (!t) continue;
      const day = new Date(t);
      day.setHours(0, 0, 0, 0);
      const slot = days.find((x) => x.d.getTime() === day.getTime());
      if (slot) slot.total += earnedOf(j);
    }

    return {
      completed,
      pendingJobs,
      days,
      stats: {
        total: round2(total),
        clean: round2(clean),
        travel: round2(travel),
        tips: round2(tips),
        week: round2(week),
        pending: round2(pending),
        count: completed.length,
        avg: completed.length ? round2(total / completed.length) : 0,
      },
    };
  }, [jobs]);

  const ready = legacy ? !!jobs : !!summary && donePaged.state !== "loading" && currentPaged.state !== "loading";
  if (!ready) return <PageLoader />;

  const paged = legacy ? null : (summary as EarningsSummary);
  const stats = paged ? paged.stats : fromJobs.stats;
  const days = paged ? paged.days : fromJobs.days;
  const pendingJobs: Job[] = paged ? currentPaged.rows.filter((j) => j.status === "pending_review") : fromJobs.pendingJobs;
  const completed: Job[] = paged ? donePaged.rows : fromJobs.completed;
  const nameOf = (j: Job) => (j as Partial<CrewPagedJob>).customer_name ?? names[j.customer_id] ?? "Customer";

  const available = Math.max(0, round2(stats.total - cashedOut));
  const maxDay = Math.max(1, ...days.map((d) => d.total));
  const cleanPct = stats.total > 0 ? (stats.clean / stats.total) * 100 : 100;
  const tipsPct = stats.total > 0 ? (stats.tips / stats.total) * 100 : 0;

  // The database's pages are shown whole; a full list from an older database is sliced here.
  const shownCompleted = paged ? { shown: completed, rest: 0 } : visibleSlice(completed, pages);

  const closePay = () => {
    setPayOpen(false);
    setPayState("idle");
  };
  const sendPay = () => {
    setPayState("sending");
    setTimeout(() => {
      setPayState("sent");
      setCashedOut((c) => round2(c + available));
    }, 900);
  };

  return (
    <div>
      <h1 className="px-1 text-2xl font-extrabold tracking-tight">Earnings</h1>
      <ErrorNote>{error}</ErrorNote>

      {/* Dasher-style dark hero */}
      <div className="mt-3 overflow-hidden rounded-3xl bg-ink text-white shadow-card">
        <div className="px-5 pb-4 pt-5">
          {/* Months of history make this a five-figure sum: the week pill sits beside the label, and the
              figure steps down a size when it wouldn't fit a small phone. */}
          <div className="flex items-start justify-between gap-3">
            <div className="pt-1 text-[11px] font-bold uppercase tracking-widest text-white/50">Total earned</div>
            <div className="shrink-0 rounded-full bg-white/10 px-3 py-1.5 text-right">
              <div className="text-[10px] font-semibold text-white/50">This week</div>
              <div className="text-sm font-black tabular-nums text-emerald-400">{money(stats.week)}</div>
            </div>
          </div>
          <div
            className={clsx(
              "mt-0.5 font-black tracking-tight text-brand tabular-nums",
              money(stats.total).length > 10 ? "text-4xl max-[379px]:text-3xl" : money(stats.total).length > 7 ? "text-5xl max-[379px]:text-4xl" : "text-5xl",
            )}
          >
            {money(stats.total)}
          </div>

          {/* Clean vs travel split */}
          <div className="mt-4">
            <div className="flex h-2 overflow-hidden rounded-full bg-white/10">
              <div className="h-full bg-brand" style={{ width: `${cleanPct}%` }} />
              <div className="h-full bg-emerald-400" style={{ width: `${Math.max(0, 100 - cleanPct - tipsPct)}%` }} />
              {tipsPct > 0 && <div className="h-full bg-amber-300" style={{ width: `${tipsPct}%` }} />}
            </div>
            <div className="mt-1.5 flex justify-between text-xs">
              <span className="flex items-center gap-1.5 text-white/70">
                <span className="h-2 w-2 rounded-full bg-brand" /> Cleaning <b className="text-white">{money(stats.clean)}</b>
              </span>
              <span className="flex items-center gap-1.5 text-white/70">
                <span className="h-2 w-2 rounded-full bg-emerald-400" /> Travel <b className="text-white">{money(stats.travel)}</b>
              </span>
              {stats.tips > 0 && (
                <span className="flex items-center gap-1.5 text-white/70">
                  <span className="h-2 w-2 rounded-full bg-amber-300" /> Tips <b className="text-white">{money(stats.tips)}</b>
                </span>
              )}
            </div>
          </div>

          {/* Last 7 days */}
          <div className="mt-4 flex h-20 items-end gap-1.5" aria-label="Earnings, last 7 days">
            {days.map((d, i) => (
              <div key={d.d.toISOString()} className="flex flex-1 flex-col items-center gap-1">
                <div
                  className={clsx("w-full rounded-t-md", d.total > 0 ? (i === 6 ? "bg-brand" : "bg-white/40") : "bg-white/10")}
                  style={{ height: `${Math.max(6, (d.total / maxDay) * 56)}px` }}
                  title={`${d.d.toLocaleDateString("en-US", { weekday: "short" })}: ${money(d.total)}`}
                />
                <span className={clsx("text-[10px] font-semibold", i === 6 ? "text-white" : "text-white/40")}>
                  {d.d.toLocaleDateString("en-US", { weekday: "narrow" })}
                </span>
              </div>
            ))}
          </div>
        </div>
        {/* Instant Pay is a demo feature: real cleaners are paid by BrightClean through payroll. */}
        {IS_DEMO ? (
          <div className="border-t border-white/10 bg-white/5 p-4">
            <Button size="lg" full disabled={available <= 0} onClick={() => setPayOpen(true)} className="whitespace-nowrap shadow-lg shadow-brand/25 max-[359px]:px-3">
              <Zap className="h-5 w-5 shrink-0" /> Instant Pay {available > 0 ? `· ${money(available)}` : ""}
            </Button>
            <p className="mt-1.5 text-center text-[11px] text-white/40">Demo — no real money moves</p>
          </div>
        ) : (
          <p className="border-t border-white/10 bg-white/5 px-4 py-3 text-center text-xs text-white/60">Paid by BrightClean through payroll</p>
        )}
      </div>

      <div className="mt-3 grid grid-cols-3 gap-2">
        <Stat className="bg-white shadow-card" label="Jobs" value={<span className="text-lg">{stats.count}</span>} />
        <Stat className="bg-white shadow-card" label="Avg / job" value={<span className="text-lg">{money(stats.avg)}</span>} />
        <Stat
          className="bg-white shadow-card"
          label="Pending"
          value={<span className="text-lg text-violet-700">{money(stats.pending)}</span>}
        />
      </div>
      {rating && rating.count > 0 && rating.average !== null && (
        <p className="mt-2 flex items-center justify-center gap-1.5 text-sm font-semibold text-ink-2">
          <Star className="h-4 w-4 fill-amber-400 text-amber-400" aria-hidden />
          {rating.average.toFixed(1)} from {rating.count} rating{rating.count === 1 ? "" : "s"} in the last 90 days
        </p>
      )}

      {pendingJobs.length > 0 && (
        <>
          <SectionTitle
            action={
              <span className="flex items-center gap-1 text-xs font-semibold text-violet-700">
                <Hourglass className="h-3.5 w-3.5" /> Released on approval
              </span>
            }
          >
            Pending payouts
          </SectionTitle>
          <div className="space-y-3">
            {pendingJobs.map((j) => (
              <CrewJobCard key={j.id} job={j} customerName={nameOf(j)} />
            ))}
          </div>
        </>
      )}

      <SectionTitle>{stats.count > PAGE_SIZE ? `Completed jobs · ${stats.count}` : "Completed jobs"}</SectionTitle>
      {completed.length === 0 ? (
        <EmptyState icon={<Wallet className="h-10 w-10" />} title="No payouts yet" body="Finish a job and get it approved — your earnings land here." />
      ) : (
        <>
          <div className="space-y-3">
            {shownCompleted.shown.map((j) => (
              <CrewJobCard key={j.id} job={j} customerName={nameOf(j)} />
            ))}
          </div>
          {shownCompleted.rest > 0 && (
            <LoadMore auto={false} className="pt-3" label={moreLabel(shownCompleted.rest, PAGE_SIZE)} onMore={() => setPages((n) => n + 1)} />
          )}
          {paged && donePaged.hasMore && <LoadMore auto={false} className="pt-3" label="Show more completed" loading={donePaged.loadingMore} onMore={donePaged.loadMore} />}
        </>
      )}

      <Sheet
        open={IS_DEMO && payOpen}
        onClose={closePay}
        title="Instant Pay"
        footer={
          payState === "sent" ? (
            <Button size="lg" full variant="dark" onClick={closePay}>
              Done
            </Button>
          ) : (
            <Button size="lg" full loading={payState === "sending"} onClick={sendPay}>
              Cash out {money(available)}
            </Button>
          )
        }
      >
        {payState === "sent" ? (
          <div className="flex flex-col items-center py-6 text-center">
            <CheckCircle2 className="h-14 w-14 text-emerald-600" />
            <p className="mt-3 text-xl font-extrabold">On its way!</p>
            <p className="mt-1 text-sm text-ink-3">Sent to Test Debit •••• 4242. Demo mode — no real money moved.</p>
          </div>
        ) : (
          <div className="space-y-3 pb-2">
            <div className="rounded-2xl bg-ink px-4 py-5 text-center text-white">
              <div className="text-[11px] font-bold uppercase tracking-widest text-white/50">Available now</div>
              <div className="mt-1 text-4xl font-black tracking-tight text-brand tabular-nums">{money(available)}</div>
            </div>
            <div className="space-y-1.5 rounded-2xl bg-surface p-4 text-sm">
              <div className="flex justify-between">
                <span className="text-ink-3">Cleaning</span>
                <span className="font-bold">{money(stats.clean)}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-ink-3">Travel share</span>
                <span className="font-bold">{money(stats.travel)}</span>
              </div>
              {cashedOut > 0 && (
                <div className="flex justify-between">
                  <span className="text-ink-3">Already cashed out</span>
                  <span className="font-bold">−{money(cashedOut)}</span>
                </div>
              )}
              <div className="flex justify-between">
                <span className="text-ink-3">Instant Pay fee</span>
                <span className="font-bold text-emerald-700">Free</span>
              </div>
              <div className="flex items-center justify-between border-t border-line pt-1.5">
                <span className="text-ink-3">Destination</span>
                <span className="flex items-center gap-1 font-bold">
                  <CreditCard className="h-4 w-4 text-ink-3" /> Test Debit •••• 4242
                </span>
              </div>
            </div>
            {stats.pending > 0 && (
              <p className="text-center text-xs text-ink-3">{money(stats.pending)} more unlocks when customers approve their walk-throughs.</p>
            )}
          </div>
        )}
      </Sheet>
    </div>
  );
}
