"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Briefcase, Camera, ChevronRight, ClipboardCheck, Home, Loader2, MapPin, Receipt, Sparkles, Truck } from "lucide-react";
import { BrandMark } from "@/components/brand/BrandMark";
import clsx from "clsx";
import { useAuth } from "@/components/providers/AuthProvider";
import { ErrorNote, PageLoader } from "@/components/ui";
import { APP_VERSION } from "@/lib/version";
import { homeFor, type DemoAccount } from "@/lib/supabase";
import { errMsg } from "@/lib/format";
import { IS_LIVE } from "@/lib/mode";
import { ButtonLink } from "@/components/auth/AuthUI";
import { ColorModeButton } from "@/components/ColorModeButton";

const ENTRIES: {
  role: DemoAccount;
  title: string;
  who: string;
  icon: React.ComponentType<{ className?: string }>;
  tone: string;
}[] = [
  { role: "customer", title: "Continue as Customer", who: "Alex · Plus member", icon: Home, tone: "bg-brand text-white hover:bg-brand-dark" },
  { role: "newcomer", title: "Try a first clean", who: "Sam · new customer", icon: Sparkles, tone: "bg-brand-soft text-brand-dark hover:bg-surface-2" },
  { role: "crew", title: "Continue as Cleaning Crew", who: "Jordan · Sparkle Squad", icon: Truck, tone: "bg-ink text-on-ink hover:opacity-90" },
  {
    role: "owner",
    title: "Continue as Business Owner",
    who: "BrightClean · rates, hubs & jobs",
    icon: Briefcase,
    tone: "bg-card text-ink border-2 border-ink hover:bg-surface-2",
  },
];

const PROPS: { icon: React.ComponentType<{ className?: string }>; title: string; body: string }[] = [
  { icon: Camera, title: "Photo-verified cleans", body: "Before & after shots for every room, live as the crew works." },
  { icon: ClipboardCheck, title: "Digital walk-through", body: "Approve room by room, or flag a touch-up before you pay the balance." },
  { icon: Receipt, title: "Transparent pricing", body: "See your deposit, remaining balance and cancellation terms before booking." },
  { icon: MapPin, title: "Local hubs", body: "Free within each hub's radius; a small per-mile travel fee beyond it." },
];

export default function Landing() {
  const { session, profile, loading, signInDemo } = useAuth();
  const router = useRouter();
  const [busy, setBusy] = useState<DemoAccount | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loading && session && profile && !busy) router.replace(homeFor(profile.role));
  }, [loading, session, profile, router, busy]);

  const go = async (role: DemoAccount) => {
    setBusy(role);
    setError(null);
    try {
      await signInDemo(role);
      router.replace(homeFor(role === "newcomer" ? "customer" : role));
    } catch (e) {
      setError(errMsg(e));
      setBusy(null);
    }
  };

  if (!busy && (loading || (session && profile))) return <PageLoader />;

  return (
    <div className={clsx("mx-auto flex min-h-dvh max-w-md flex-col bg-surface", IS_LIVE && "md:max-w-none md:flex-row")}>
      {/* Hero. On the live site it becomes a full-height panel beside the content from 768px up. */}
      <section
        className={clsx(
          "relative overflow-hidden bg-brand px-6 pb-14 pt-10 text-white",
          IS_LIVE && "md:flex md:w-[46%] md:max-w-2xl md:shrink-0 md:flex-col md:justify-center md:px-12 md:py-12 lg:px-16 md:[&>h1]:mt-12 md:[&>h1]:text-[52px] md:[&>p]:max-w-sm md:[&>p]:text-lg",
        )}
      >
        <div className="pointer-events-none absolute -right-16 -top-16 h-56 w-56 rounded-full bg-white/10" />
        <div className="pointer-events-none absolute -bottom-20 -left-10 h-48 w-48 rounded-full bg-black/10" />
        <div className="relative flex items-center gap-2">
          <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-white">
            <BrandMark size={28} className="h-7 w-auto" />
          </span>
          <div className="leading-tight">
            <p className="text-xl font-black tracking-tight">ClearSweep</p>
            <p className="text-[11px] font-semibold uppercase tracking-wider text-white/80">by BrightClean</p>
          </div>
          <span className="ml-auto rounded-md bg-white/20 px-1.5 py-0.5 text-[11px] font-bold">v{APP_VERSION}</span>
          <ColorModeButton />
        </div>

        <h1 className="relative mt-9 text-[36px] font-black leading-[1.02] tracking-tight">
          See every room
          <br />
          get clean.
        </h1>
        <p className="relative mt-3 max-w-xs text-[15px] text-white/90">
          Ten years of BrightClean know-how, now on your phone: review room-by-room photos and request touch-ups before the review window ends.
        </p>
      </section>

      <div className={clsx("flex flex-1 flex-col", IS_LIVE && "md:items-center md:justify-center md:px-8 md:py-12")}>
      <div className={clsx("flex flex-1 flex-col", IS_LIVE && "md:w-full md:max-w-md md:flex-none")}>
      {/* Value props */}
      <section className={clsx("relative z-10 -mt-6 px-4", IS_LIVE && "md:mt-0 md:px-0")}>
        <div className="grid grid-cols-2 gap-2.5">
          {PROPS.map((p) => {
            const Icon = p.icon;
            return (
              <div key={p.title} className="rounded-2xl border border-line/60 bg-card p-3.5 shadow-card">
                <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-brand-soft text-brand">
                  <Icon className="h-5 w-5" />
                </span>
                <p className="mt-2 text-sm font-extrabold leading-tight">{p.title}</p>
                <p className="mt-1 text-xs leading-snug text-ink-3">{p.body}</p>
              </div>
            );
          })}
        </div>
      </section>

      {IS_LIVE ? (
        <section className="mt-auto space-y-2.5 px-4 pb-[max(2.5rem,env(safe-area-inset-bottom))] pt-8 md:mt-0 md:px-0 md:pb-0">
          <ButtonLink href="/signup">
            Book a clean <ChevronRight className="h-5 w-5" />
          </ButtonLink>
          <p className="text-center text-xs text-ink-3">Create a free account, get your price, pick a day.</p>
          <ButtonLink href="/login" variant="outline">
            Log in
          </ButtonLink>
          <p className="pt-1 text-center text-xs text-ink-3">
            On the BrightClean crew? Open the invite link BrightClean sent you to set up your account.
          </p>
        </section>
      ) : (
        <DemoEntry busy={busy} go={go} error={error} />
      )}
      </div>
      </div>
    </div>
  );
}

function DemoEntry({ busy, go, error }: { busy: DemoAccount | null; go: (role: DemoAccount) => void; error: string | null }) {
  return (
    <>
      {/* Demo entry */}
      <section className="mt-auto space-y-2.5 px-4 pb-10 pt-8">
        <p className="text-center text-xs font-bold uppercase tracking-wider text-ink-3">Try the demo — pick a seat</p>
        {ENTRIES.map((e) => {
          const Icon = e.icon;
          return (
            <button
              key={e.role}
              onClick={() => go(e.role)}
              disabled={!!busy}
              className={clsx(
                "flex w-full items-center gap-3 rounded-2xl px-4 py-3.5 text-left transition active:scale-[0.99] disabled:opacity-60",
                e.tone,
              )}
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-black/10">
                {busy === e.role ? <Loader2 className="h-5 w-5 animate-spin" /> : <Icon className="h-5 w-5" />}
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[15px] font-extrabold">{e.title}</span>
                <span className="block text-xs leading-snug opacity-75">{e.who}</span>
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 opacity-70" />
            </button>
          );
        })}
        <ErrorNote>{error}</ErrorNote>
        <p className="pt-1 text-center text-xs text-ink-3">
          Tip: open the customer view on your phone and the crew view on another device to watch updates sync
          live.
        </p>
      </section>
    </>
  );
}
