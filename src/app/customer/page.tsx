"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import {
  AlertTriangle,
  ArrowRight,
  Camera,
  Check,
  ChevronRight,
  ClipboardCheck,
  Crown,
  Gem,
  MapPin,
  Repeat,
  ShieldCheck,
  Sparkles,
} from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { RegularVisits } from "@/components/customer/RegularVisits";
import { Card, ErrorNote, PageLoader, SectionTitle } from "@/components/ui";
import { StagedPhoto } from "@/components/ui/Stage";
import { BOOKING_LABEL, STATUS_LABEL, TIER_LABEL, money, pct, windowLabel } from "@/lib/format";
import { supabase } from "@/lib/supabase";
import { num, type JobRoom } from "@/lib/types";
import {
  balanceOf,
  pickActiveJob,
  roomProgress,
  sortRooms,
  useMyJobs,
  useSubscriptionPlans,
  type JobWithRooms,
} from "@/components/customer/data";

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? "Good morning" : h < 18 ? "Good afternoon" : "Good evening";
}

export default function CustomerHome() {
  const { profile, session, refreshProfile } = useAuth();
  const { jobs, error } = useMyJobs(session?.user.id, "current");
  const { plans } = useSubscriptionPlans();

  const baselineId = profile?.baseline_job_id ?? null;
  const [baselineRooms, setBaselineRooms] = useState<JobRoom[] | null>(null);
  useEffect(() => {
    if (!baselineId) {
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
  }, [baselineId]);

  if (!profile || jobs === null) return <PageLoader />;

  const firstName = profile.full_name.split(" ")[0] || "there";
  const active = pickActiveJob(jobs);
  const openBaseline = jobs.find((j) => j.booking_type === "baseline_deep" && j.status !== "cancelled" && j.status !== "completed");
  const planActive = profile.subscription_status === "active" && !!profile.subscription_plan;
  const plan = plans?.find((p) => p.id === profile.subscription_plan) ?? null;
  const credits = num(profile.clean_credits);

  return (
    <div className="space-y-4">
      <div className="px-1 pt-1">
        <p className="text-sm font-semibold text-ink-3">{greeting()},</p>
        <h1 className="text-[28px] font-extrabold leading-tight tracking-tight">{firstName}</h1>
        {profile.address && (
          <p className="mt-0.5 flex items-center gap-1 truncate text-xs font-semibold text-ink-3">
            <MapPin className="h-3.5 w-3.5 shrink-0 text-brand" /> {profile.address}
          </p>
        )}
      </div>

      <ErrorNote>{error}</ErrorNote>

      {active && <ActiveCleanCard job={active} />}

      {!baselineId ? (
        openBaseline ? (
          <BaselineBookedCard job={openBaseline} planLabel={plans?.find((p) => p.id === openBaseline.plan_id)?.label} />
        ) : (
          <BaselineHero />
        )
      ) : (
        <>
          {planActive ? (
            <Card className="overflow-hidden">
              <div className="flex items-start gap-3 p-4">
                <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand text-white">
                  <Crown className="h-5 w-5" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="text-[11px] font-extrabold uppercase tracking-wider text-ink-3">Your plan</p>
                  <p className="text-lg font-extrabold leading-tight">{plan?.label ?? "Active plan"}</p>
                  {plan && <p className="text-sm text-ink-2">{plan.cadence} maintenance</p>}
                </div>
                <div className="text-right">
                  <p className="text-2xl font-extrabold tabular-nums text-brand">{credits}</p>
                  <p className="text-[11px] font-bold leading-tight text-ink-3">
                    deep-clean
                    <br />
                    credit{credits === 1 ? "" : "s"}
                  </p>
                </div>
              </div>
              {plan && plan.perks.length > 0 && (
                <ul className="grid gap-1 border-t border-line px-4 py-3">
                  {plan.perks.map((perk) => (
                    <li key={perk} className="flex items-start gap-1.5 text-xs text-ink-2">
                      <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" /> {perk}
                    </li>
                  ))}
                </ul>
              )}
              <div className="grid gap-2 border-t border-line p-4">
                <Link
                  href="/customer/book?type=subscription_maintenance"
                  className="flex h-12 items-center justify-center gap-2 rounded-full bg-brand font-bold text-white hover:bg-brand-dark"
                >
                  <Repeat className="h-4 w-4" /> Book maintenance clean
                </Link>
                {credits >= 1 && (
                  <Link
                    href="/customer/book?type=credit_deep"
                    className="flex h-12 items-center justify-center gap-2 rounded-full bg-ink font-bold text-on-ink hover:opacity-90"
                  >
                    <Gem className="h-4 w-4" /> Use a deep-clean credit
                  </Link>
                )}
              </div>
            </Card>
          ) : (
            <Card className="flex items-start gap-3 p-4">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-emerald-700">
                <ShieldCheck className="h-5 w-5" />
              </span>
              <div>
                <p className="text-[11px] font-extrabold uppercase tracking-wider text-ink-3">Baseline locked</p>
                <p className="font-extrabold">Pay as you go</p>
                <p className="text-sm text-ink-2">Every clean is checked against your baseline photos.</p>
              </div>
            </Card>
          )}

          {planActive && <RegularVisits profile={profile} plan={plan} jobs={jobs} onSaved={refreshProfile} />}

          <SectionTitle>Book a clean</SectionTitle>
          <Link href="/customer/book?type=one_time" className="block">
            <Card className="flex items-center gap-3 p-4 transition active:scale-[0.99]">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
                <Sparkles className="h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-lg font-extrabold">One-time clean</p>
                <p className="text-sm text-ink-2">Standard, Deep or Move-In/Out with full photo proof.</p>
              </div>
              <ChevronRight className="h-5 w-5 shrink-0 text-ink-3" />
            </Card>
          </Link>

          {baselineRooms && baselineRooms.some((r) => r.crew_after_photo_url) && (
            <Card className="p-4">
              <p className="flex items-center gap-1.5 text-sm font-extrabold">
                <ShieldCheck className="h-4 w-4 text-violet-600" /> Your baseline photos
              </p>
              <p className="mb-3 text-xs text-ink-3">Every clean is compared against these.</p>
              <div className="grid grid-cols-2 gap-2.5">
                {baselineRooms
                  .filter((r) => r.crew_after_photo_url)
                  .slice(0, 6)
                  .map((r) => (
                    <div key={r.id}>
                      <StagedPhoto src={r.crew_after_photo_url} stage="baseline" alt={`${r.room_name} baseline`} />
                      <p className="mt-1 truncate text-xs font-bold">{r.room_name}</p>
                    </div>
                  ))}
              </div>
            </Card>
          )}
        </>
      )}
    </div>
  );
}

function BaselineHero() {
  const [terms, setTerms] = useState<{ deposit_pct: number; cancel_free_hours: number } | null>(null);
  useEffect(() => {
    let alive = true;
    supabase()
      .from("rate_card")
      .select("deposit_pct, cancel_free_hours")
      .maybeSingle()
      .then(({ data }) => {
        if (alive && data)
          setTerms({ deposit_pct: num(data.deposit_pct), cancel_free_hours: num(data.cancel_free_hours) });
      });
    return () => {
      alive = false;
    };
  }, []);
  const why = [
    { icon: Camera, text: "Your crew photographs every room Before and After." },
    { icon: ShieldCheck, text: "Those After photos become your home's baseline." },
    { icon: ClipboardCheck, text: "Every future clean is checked against that standard." },
  ];
  return (
    <div className="overflow-hidden rounded-2xl bg-hero text-white shadow-card">
      <div className="p-5">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-brand px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wide">
          <Sparkles className="h-3 w-3" /> Step 1
        </span>
        <h2 className="mt-2 text-2xl font-extrabold leading-tight">Start with your Baseline Deep Clean</h2>
        <p className="mt-1 text-sm text-white/75">
          Every new home begins with one top-to-bottom reset. It sets the photo standard every future clean is checked
          against.
        </p>
        <ul className="mt-4 space-y-2.5">
          {why.map(({ icon: Icon, text }) => (
            <li key={text} className="flex items-start gap-2.5 text-sm">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-white/10">
                <Icon className="h-4 w-4" />
              </span>
              <span className="pt-1">{text}</span>
            </li>
          ))}
        </ul>
        <Link
          href="/customer/book?type=baseline_deep"
          className="mt-5 flex h-13 items-center justify-center gap-2 whitespace-nowrap rounded-full bg-brand px-4 font-extrabold text-white hover:bg-brand-dark max-[359px]:text-[15px]"
        >
          Book my Baseline Deep Clean <ArrowRight className="h-4 w-4" />
        </Link>
        {terms && (
          <p className="mt-2 text-center text-[11px] text-white/60">
            {pct(terms.deposit_pct)} deposit today · free cancellation up to {terms.cancel_free_hours} h before
          </p>
        )}
      </div>
    </div>
  );
}

function BaselineBookedCard({ job, planLabel }: { job: JobWithRooms; planLabel?: string }) {
  return (
    <Card className="p-4">
      <div className="flex items-start gap-3">
        <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-soft text-brand">
          <ShieldCheck className="h-5 w-5" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-[11px] font-extrabold uppercase tracking-wider text-ink-3">Baseline booked</p>
          <p className="font-extrabold">{TIER_LABEL[job.service_tier]} · {windowLabel(job.scheduled_window, job.scheduled_end)}</p>
          <p className="mt-1 text-sm text-ink-2">
            After walk-through approval, your baseline is locked
            {planLabel ? ` and your ${planLabel} plan starts` : ""}. Then maintenance and one-time cleans unlock.
          </p>
        </div>
      </div>
    </Card>
  );
}

function ActiveCleanCard({ job }: { job: JobWithRooms }) {
  const { done, total, pct } = roomProgress(job.job_rooms);
  const review = job.status === "pending_review";
  const scope = job.status === "scope_adjustment_pending";

  if (review) {
    return (
      <Link href={`/customer/jobs/${job.id}`} className="block">
        <div className="overflow-hidden rounded-2xl bg-brand p-4 text-white shadow-card transition active:scale-[0.99]">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-white/20 px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wide">
            <span className="h-1.5 w-1.5 animate-ping rounded-full bg-white" /> Action needed
          </span>
          <p className="mt-2 text-xl font-extrabold leading-tight">Your walk-through is ready</p>
          <p className="mt-0.5 text-sm text-white/85">
            {BOOKING_LABEL[job.booking_type]} · {total} room{total === 1 ? "" : "s"} cleaned. Check the Before / After photos,
            then approve or ask for a touch-up.
          </p>
          <span className="mt-3 flex h-12 items-center justify-center gap-2 rounded-full bg-white font-extrabold text-brand-dark">
            Review & approve · {money(balanceOf(job))} balance <ArrowRight className="h-4 w-4" />
          </span>
        </div>
      </Link>
    );
  }

  const badge =
    job.status === "open"
      ? "Matching crew"
      : job.status === "accepted"
        ? "Crew assigned"
        : job.status === "touch_up"
          ? "Touch-up"
          : scope
            ? "Scope change"
            : "Cleaning live";
  return (
    <Link href={`/customer/jobs/${job.id}`} className="block">
      <div className="rounded-2xl bg-hero p-4 text-white shadow-card transition active:scale-[0.99]">
        <div className="flex items-center justify-between">
          <span
            className={clsx(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[10px] font-extrabold uppercase tracking-wide",
              scope || job.status === "touch_up" ? "bg-orange-500" : "bg-brand",
            )}
          >
            <span className="h-1.5 w-1.5 animate-ping rounded-full bg-white" />
            {badge}
          </span>
          <span className="flex items-center gap-1 text-xs font-bold text-white/70">
            Watch live <ChevronRight className="h-3.5 w-3.5" />
          </span>
        </div>
        <p className="mt-2 text-lg font-extrabold">
          {TIER_LABEL[job.service_tier]} <span className="font-semibold text-white/60">· {BOOKING_LABEL[job.booking_type]}</span>
        </p>
        <p className="text-xs text-white/60">
          {windowLabel(job.scheduled_window, job.scheduled_end)} · {STATUS_LABEL[job.status]}
        </p>
        {total > 0 && (
          <div className="mt-3">
            <div className="mb-1 flex justify-between text-[11px] font-bold text-white/70">
              <span>
                {done}/{total} rooms verified
              </span>
              <span>{pct}%</span>
            </div>
            <div className="h-1.5 overflow-hidden rounded-full bg-white/15">
              <div className="h-full rounded-full bg-brand transition-all duration-500" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}
        {scope && (
          <p className="mt-3 flex items-center gap-1.5 rounded-xl border border-orange-400/40 bg-orange-500/20 px-3 py-1.5 text-[11px] font-bold text-[#ffedd5]">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-orange-300" /> Action needed: crew requested a scope change
          </p>
        )}
      </div>
    </Link>
  );
}
