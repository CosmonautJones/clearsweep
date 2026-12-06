"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { Building2, CheckCircle2, ChevronRight, Tag, UserPlus } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { opsRpc } from "@/components/ops/rpc";
import { confirmHubOnDevice, firstSteps, hubConfirmedOnDevice, type FirstStepId } from "@/lib/firstSteps";
import type { Hub, RateCard } from "@/lib/types";

const ROW = "flex w-full items-center gap-3 px-4 py-3.5 text-left";

function StepIcon({ icon: Icon }: { icon: React.ComponentType<{ className?: string }> }) {
  return (
    <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand">
      <Icon className="h-5 w-5" />
    </span>
  );
}

/**
 * Shown on the owner's overview until the first job exists: the three things to set up before
 * customers book (prices, hub address, a cleaner). Each row goes away once it is done.
 */
export function FirstSteps({ totalJobs, rate, hub }: { totalJobs: number; rate: RateCard | null; hub: Hub | null }) {
  const { session } = useAuth();
  const ownerId = session?.user.id;
  const active = totalJobs === 0;

  const [hubOk, setHubOk] = useState(true);
  useEffect(() => setHubOk(hubConfirmedOnDevice(ownerId)), [ownerId]);

  // Crew members and waiting invites: only asked for while the checklist can show.
  const [crew, setCrew] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    let alive = true;
    void opsRpc<{ members?: unknown; invites?: unknown }>("list_crew").then(({ data, error }) => {
      if (!alive || error || !data) return;
      setCrew((Array.isArray(data.members) ? data.members.length : 0) + (Array.isArray(data.invites) ? data.invites.length : 0));
    });
    return () => {
      alive = false;
    };
  }, [active]);

  if (!active || !rate) return null;
  const todo = firstSteps({ totalJobs, ratesSavedBy: rate.updated_by, hubConfirmed: hubOk, crewOrInvites: crew });
  const has = (id: FirstStepId) => todo.includes(id);

  if (todo.length === 0) {
    // Still waiting on the crew list: say nothing rather than flash "all set".
    if (crew === null) return null;
    return (
      <section aria-label="First steps" className="flex items-start gap-3 rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
        <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-emerald-600" />
        <div className="min-w-0">
          <p className="font-extrabold text-emerald-950">You&apos;re ready for bookings</p>
          <p className="mt-0.5 text-sm text-emerald-900">
            Prices, hub and crew are set. The numbers below fill in as customers book their first cleans.
          </p>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby="first-steps-title" className="overflow-hidden rounded-2xl border-2 border-brand/30 bg-card shadow-card">
      <div className="bg-brand-soft/60 px-4 pb-3 pt-4">
        <p className="text-xs font-bold uppercase tracking-wider text-brand-dark">First steps</p>
        <h2 id="first-steps-title" className="mt-0.5 text-lg font-black leading-tight tracking-tight">
          Get ready for your first booking
        </h2>
        <p className="mt-1 text-sm text-ink-2">
          {todo.length === 1 ? "One thing left" : `${todo.length} things left`} before customers book. Each one disappears when it&apos;s done.
        </p>
      </div>
      <ul className="divide-y divide-line/70">
        {has("prices") && (
          <li>
            <Link href="/owner/pricing" className={`${ROW} hover:bg-surface`}>
              <StepIcon icon={Tag} />
              <span className="min-w-0 flex-1">
                <span className="block font-extrabold leading-snug">Set your prices</span>
                <span className="block text-sm text-ink-3">The rates are a draft. Save them once they match what you charge.</span>
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 text-ink-3" />
            </Link>
          </li>
        )}
        {has("hub") && (
          <li className="px-4 py-3.5">
            <div className="flex items-start gap-3">
              <StepIcon icon={Building2} />
              <div className="min-w-0 flex-1">
                <p className="font-extrabold leading-snug">Check the hub address</p>
                <p className="text-sm text-ink-3">Travel fees and the service area are measured from here.</p>
              </div>
            </div>
            <div>
                {hub ? (
                  <p className="mt-3 rounded-xl bg-surface-2 px-3.5 py-2.5 text-sm text-ink-2">
                    <span className="font-bold text-ink">{hub.name}</span>
                    <span className="block [overflow-wrap:anywhere]">{hub.address}</span>
                  </p>
                ) : (
                  <p className="mt-3 rounded-xl bg-amber-50 px-3.5 py-2.5 text-sm font-semibold text-amber-900">You don&apos;t have a hub yet.</p>
                )}
                <div className="mt-2.5 flex gap-2">
                  {hub && (
                    <button
                      type="button"
                      onClick={() => {
                        confirmHubOnDevice(ownerId);
                        setHubOk(true);
                      }}
                      className="inline-flex h-11 min-w-0 flex-1 items-center justify-center whitespace-nowrap rounded-full bg-ink px-4 text-sm font-semibold text-on-ink transition hover:opacity-90 active:scale-[0.98]"
                    >
                      It&apos;s right
                    </button>
                  )}
                  <Link
                    href="/owner/hubs"
                    className="inline-flex h-11 min-w-0 flex-1 items-center justify-center whitespace-nowrap rounded-full bg-surface-2 px-4 text-sm font-semibold text-ink transition hover:bg-line"
                  >
                    {hub ? "Change it" : "Add a hub"}
                  </Link>
                </div>
            </div>
          </li>
        )}
        {has("crew") && (
          <li>
            <Link href="/owner/crew" className={`${ROW} hover:bg-surface`}>
              <StepIcon icon={UserPlus} />
              <span className="min-w-0 flex-1">
                <span className="block font-extrabold leading-snug">Invite a cleaner</span>
                <span className="block text-sm text-ink-3">Only people you invite can see and claim cleans.</span>
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 text-ink-3" />
            </Link>
          </li>
        )}
      </ul>
    </section>
  );
}
