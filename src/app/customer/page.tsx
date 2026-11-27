"use client";

import Link from "next/link";
import clsx from "clsx";
import { ArrowRight, Camera, ChevronRight, Gift, Lock, Repeat, ShieldCheck, Sparkles } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Card, ErrorNote, PageLoader, SectionTitle, StatusBadge } from "@/components/ui";
import { TIER_LABEL, windowLabel } from "@/lib/format";
import { CREDITS_FOR_FREE_DEEP } from "@/lib/pricing";
import { num } from "@/lib/types";
import { roomProgress, useMyJobs, type JobWithRooms } from "@/components/customer/data";

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export default function CustomerHome() {
  const { profile, session } = useAuth();
  const { jobs, error } = useMyJobs(session?.user.id);

  if (!profile || jobs === null) return <PageLoader />;

  const credits = num(profile.clean_credits);
  const canRedeem = credits >= CREDITS_FOR_FREE_DEEP;
  const subActive = profile.subscription_status === "active" && !!profile.baseline_job_id;
  const RANK: Record<string, number> = { in_progress: 0, scope_adjustment_pending: 0, accepted: 1, open: 2 };
  const active = jobs
    .filter((j) => j.status !== "completed")
    .sort((a, b) => (RANK[a.status] ?? 9) - (RANK[b.status] ?? 9))[0];
  const firstName = profile.full_name.split(" ")[0] || "there";

  return (
    <div className="space-y-3">
      <div className="px-1 pt-1">
        <p className="text-sm font-medium text-ink-3">{greeting()},</p>
        <h1 className="text-[28px] font-extrabold leading-tight tracking-tight">{firstName}</h1>
      </div>

      <ErrorNote>{error}</ErrorNote>

      {active && <ActiveCleanCard job={active} />}

      {/* Clean Credits */}
      <Card className="overflow-hidden p-4">
        <div className="flex items-start justify-between">
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Clean Credits</p>
            <p className="mt-1 text-lg font-extrabold leading-snug">
              {Math.min(credits, CREDITS_FOR_FREE_DEEP)} / {CREDITS_FOR_FREE_DEEP} cleans
              <span className="font-semibold text-ink-2"> toward a free Deep Clean</span>
            </p>
          </div>
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
            <Gift className="h-5 w-5" />
          </span>
        </div>
        <div className="mt-3 flex gap-1.5" aria-label={`${credits} of ${CREDITS_FOR_FREE_DEEP} credits`}>
          {Array.from({ length: CREDITS_FOR_FREE_DEEP }, (_, i) => (
            <span
              key={i}
              className={clsx("h-2.5 flex-1 rounded-full transition-colors", i < credits ? "bg-brand" : "bg-surface-2")}
            />
          ))}
        </div>
        {canRedeem ? (
          <Link
            href="/customer/book?type=pay_per_clean&tier=deep&redeem=1"
            className="mt-4 flex h-12 items-center justify-center gap-2 rounded-full bg-brand font-semibold text-white hover:bg-brand-dark"
          >
            <Sparkles className="h-4 w-4" /> Redeem free Deep Clean
          </Link>
        ) : (
          <p className="mt-3 text-xs text-ink-3">
            Every completed Pay-Per-Clean earns +1 credit. {CREDITS_FOR_FREE_DEEP - credits} more to go.
          </p>
        )}
      </Card>

      {/* Subscription */}
      <Card className="p-4">
        <div className="flex items-start gap-3">
          <span
            className={clsx(
              "flex h-10 w-10 shrink-0 items-center justify-center rounded-full",
              subActive ? "bg-brand text-white" : "bg-surface-2 text-ink-2",
            )}
          >
            {subActive ? <ShieldCheck className="h-5 w-5" /> : <Lock className="h-5 w-5" />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Subscription</p>
            {subActive ? (
              <>
                <p className="mt-0.5 font-extrabold">Active</p>
                <p className="text-sm text-ink-2">Baseline locked · maintenance cleans 20% off</p>
              </>
            ) : (
              <>
                <p className="mt-0.5 font-extrabold">Not started</p>
                <p className="text-sm text-ink-2">
                  Start with one Deep Clean. Your crew&apos;s After photos become your home&apos;s visual Baseline, then
                  every maintenance clean is 20% off and compared against it.
                </p>
              </>
            )}
          </div>
        </div>
        <Link
          href={subActive ? "/customer/book?type=subscription_maintenance" : "/customer/book?type=subscription_deep_baseline"}
          className="mt-4 flex h-12 items-center justify-center gap-2 rounded-full bg-ink font-semibold text-white hover:opacity-90"
        >
          {subActive ? (
            <>
              <Repeat className="h-4 w-4" /> Book maintenance clean
            </>
          ) : (
            <>
              <Camera className="h-4 w-4" /> Book baseline Deep Clean
            </>
          )}
        </Link>
      </Card>

      <SectionTitle>Book a clean</SectionTitle>
      <div className="grid gap-3">
        <OptionCard
          href="/customer/book?type=pay_per_clean"
          tag="Option A"
          title="Pay-Per-Clean"
          body="Book any tier, any time. Earns +1 Clean Credit when it's done."
          badge="+1 credit"
        />
        <OptionCard
          href={subActive ? "/customer/book?type=subscription_maintenance" : "/customer/book?type=subscription_deep_baseline"}
          tag="Option B"
          title="Subscription Plan"
          body={
            subActive
              ? "Your baseline is locked. Recurring Standard cleans at 20% off."
              : "Begins with a baseline Deep Clean, then unlocks discounted maintenance cleans."
          }
          badge="20% off"
        />
      </div>
    </div>
  );
}

function OptionCard({ href, tag, title, body, badge }: { href: string; tag: string; title: string; body: string; badge: string }) {
  return (
    <Link href={href} className="block">
      <Card className="flex items-center gap-3 p-4 transition active:scale-[0.99]">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-bold uppercase tracking-wider text-ink-3">{tag}</span>
            <span className="rounded-full bg-brand-soft px-2 py-0.5 text-[11px] font-bold text-brand-dark">{badge}</span>
          </div>
          <p className="mt-1 text-lg font-extrabold">{title}</p>
          <p className="text-sm text-ink-2">{body}</p>
        </div>
        <ChevronRight className="h-5 w-5 shrink-0 text-ink-3" />
      </Card>
    </Link>
  );
}

function ActiveCleanCard({ job }: { job: JobWithRooms }) {
  const { done, total, pct } = roomProgress(job.job_rooms);
  const pending = job.status === "scope_adjustment_pending";
  return (
    <Link href={`/customer/jobs/${job.id}`} className="block">
      <Card className={clsx("p-4 transition active:scale-[0.99]", pending ? "ring-2 ring-orange-300" : "ring-2 ring-brand/30")}>
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Active clean</p>
          <StatusBadge status={job.status} />
        </div>
        <p className="mt-1 text-lg font-extrabold">{TIER_LABEL[job.service_tier]}</p>
        <p className="text-sm text-ink-2">{windowLabel(job.scheduled_window, job.scheduled_end)}</p>
        <div className="mt-3">
          <div className="mb-1 flex justify-between text-xs font-semibold text-ink-2">
            <span>
              {done} / {total} rooms done
            </span>
            <span>{pct}%</span>
          </div>
          <div className="h-2 overflow-hidden rounded-full bg-surface-2">
            <div className="h-full rounded-full bg-brand transition-all duration-500" style={{ width: `${pct}%` }} />
          </div>
        </div>
        <p className="mt-3 flex items-center gap-1 text-sm font-semibold text-brand">
          {pending ? "Review scope change" : "Track live"} <ArrowRight className="h-4 w-4" />
        </p>
      </Card>
    </Link>
  );
}
