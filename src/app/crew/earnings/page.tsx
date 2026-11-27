"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CheckCircle2, Wallet, Zap } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card, EmptyState, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { CrewJobCard } from "@/components/crew/CrewJobCard";
import { Stat } from "@/components/crew/CrewUI";
import { fetchNames, normalizeJob, payoutOf, type NameMap } from "@/components/crew/crewData";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { errMsg, money } from "@/lib/format";
import type { Job } from "@/lib/types";

/** Monday 00:00 local of the current week. */
function startOfWeek(d = new Date()) {
  const s = new Date(d);
  s.setHours(0, 0, 0, 0);
  s.setDate(s.getDate() - ((s.getDay() + 6) % 7));
  return s;
}

export default function CrewEarningsPage() {
  const { session } = useAuth();
  const uid = session?.user.id;
  const [jobs, setJobs] = useState<Job[] | null>(null);
  const [names, setNames] = useState<NameMap>({});
  const [error, setError] = useState<string | null>(null);
  const [payOpen, setPayOpen] = useState(false);
  const [payState, setPayState] = useState<"idle" | "sending" | "sent">("idle");

  const load = useCallback(async () => {
    if (!uid) return;
    const { data, error: e } = await supabase()
      .from("jobs")
      .select("*")
      .eq("crew_id", uid)
      .eq("status", "completed")
      .order("completed_at", { ascending: false });
    if (e) {
      setError(errMsg(e));
      setJobs((j) => j ?? []);
      return;
    }
    const rows = ((data ?? []) as Job[]).map(normalizeJob);
    setNames(await fetchNames(rows.map((j) => j.customer_id)));
    setJobs(rows);
    setError(null);
  }, [uid]);

  useEffect(() => {
    load();
  }, [load]);
  useRealtime(uid ? [{ table: "jobs", filter: `crew_id=eq.${uid}` }] : [], () => load(), [uid, load]);

  const stats = useMemo(() => {
    const list = jobs ?? [];
    const total = list.reduce((s, j) => s + payoutOf(j), 0);
    const weekStart = startOfWeek().getTime();
    const week = list
      .filter((j) => j.completed_at && new Date(j.completed_at).getTime() >= weekStart)
      .reduce((s, j) => s + payoutOf(j), 0);
    return { total, week, count: list.length, avg: list.length ? total / list.length : 0 };
  }, [jobs]);

  if (!jobs) return <PageLoader />;

  const closePay = () => {
    setPayOpen(false);
    setPayState("idle");
  };
  const sendPay = () => {
    setPayState("sending");
    setTimeout(() => setPayState("sent"), 900);
  };

  return (
    <div>
      <h1 className="px-1 text-2xl font-extrabold tracking-tight">Earnings</h1>
      <ErrorNote>{error}</ErrorNote>

      <Card className="mt-3 overflow-hidden p-0">
        <div className="bg-ink px-5 py-5 text-white">
          <div className="text-xs font-bold uppercase tracking-widest text-white/60">Total paid out</div>
          <div className="mt-1 text-5xl font-black tracking-tight">{money(stats.total)}</div>
          <div className="mt-1 text-sm text-white/70">
            This week <span className="font-bold text-white">{money(stats.week)}</span>
          </div>
        </div>
        <div className="p-4">
          <Button size="lg" full disabled={stats.total <= 0} onClick={() => setPayOpen(true)}>
            <Zap className="h-5 w-5" /> Instant Pay (demo)
          </Button>
        </div>
      </Card>

      <div className="mt-3 grid grid-cols-2 gap-2">
        <Stat className="bg-white shadow-card" label="Jobs completed" value={<span className="text-xl">{stats.count}</span>} />
        <Stat className="bg-white shadow-card" label="Avg per job" value={<span className="text-xl">{money(Math.round(stats.avg * 100) / 100)}</span>} />
      </div>

      <SectionTitle>Completed jobs</SectionTitle>
      {jobs.length === 0 ? (
        <EmptyState
          icon={<Wallet className="h-10 w-10" />}
          title="No payouts yet"
          body="Complete your first job and your earnings land here."
        />
      ) : (
        <div className="space-y-3">
          {jobs.map((j) => (
            <CrewJobCard key={j.id} job={j} customerName={names[j.customer_id] ?? "Customer"} />
          ))}
        </div>
      )}

      <Sheet
        open={payOpen}
        onClose={closePay}
        title="Instant Pay"
        footer={
          payState === "sent" ? (
            <Button size="lg" full variant="dark" onClick={closePay}>
              Done
            </Button>
          ) : (
            <Button size="lg" full loading={payState === "sending"} onClick={sendPay}>
              Cash out {money(stats.total)}
            </Button>
          )
        }
      >
        {payState === "sent" ? (
          <div className="flex flex-col items-center py-6 text-center">
            <CheckCircle2 className="h-14 w-14 text-brand" />
            <p className="mt-3 text-xl font-extrabold">{money(stats.total)} on its way</p>
            <p className="mt-1 text-sm text-ink-3">Sent to Test Debit •••• 4242. Demo mode — no real money moved.</p>
          </div>
        ) : (
          <div className="space-y-3 pb-2">
            <p className="text-sm text-ink-2">
              Transfer your balance to your debit card in minutes. In this demo nothing is actually sent.
            </p>
            <div className="rounded-2xl bg-surface p-4">
              <div className="flex justify-between text-sm">
                <span className="text-ink-3">Available balance</span>
                <span className="font-bold">{money(stats.total)}</span>
              </div>
              <div className="mt-1 flex justify-between text-sm">
                <span className="text-ink-3">Instant Pay fee</span>
                <span className="font-bold">{money(0)}</span>
              </div>
              <div className="mt-1 flex justify-between text-sm">
                <span className="text-ink-3">Destination</span>
                <span className="font-bold">Test Debit •••• 4242</span>
              </div>
            </div>
          </div>
        )}
      </Sheet>
    </div>
  );
}
