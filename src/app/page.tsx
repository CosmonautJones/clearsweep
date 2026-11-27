"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Home, Sparkles, Truck, Camera, Radio, ShieldCheck } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, ErrorNote, PageLoader } from "@/components/ui";
import { APP_VERSION } from "@/lib/version";
import { errMsg } from "@/lib/format";
import type { Role } from "@/lib/types";

export default function Landing() {
  const { session, profile, loading, signInDemo } = useAuth();
  const router = useRouter();
  const [busy, setBusy] = useState<Role | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!loading && session && profile) router.replace(profile.role === "crew" ? "/crew" : "/customer");
  }, [loading, session, profile, router]);

  const go = async (role: Role) => {
    setBusy(role);
    setError(null);
    try {
      await signInDemo(role);
      router.replace(role === "crew" ? "/crew" : "/customer");
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setBusy(null);
    }
  };

  if (loading || (session && profile)) return <PageLoader />;

  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col px-6 pb-10 pt-14">
      <div className="flex items-center gap-2">
        <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-brand text-white">
          <Sparkles className="h-5 w-5" />
        </span>
        <span className="text-2xl font-extrabold tracking-tight">ClearSweep</span>
        <span className="rounded-md bg-surface-2 px-1.5 py-0.5 text-[11px] font-semibold text-ink-3">v{APP_VERSION}</span>
      </div>

      <h1 className="mt-10 text-[34px] font-extrabold leading-[1.05] tracking-tight">
        See every room
        <br />
        get clean.
      </h1>
      <p className="mt-3 text-ink-2">
        Photograph what you want cleaned. Crews see the exact scope before they accept, then post before &amp; after
        photos room by room, live.
      </p>

      <ul className="mt-8 space-y-3 text-sm text-ink-2">
        <li className="flex items-center gap-3"><Camera className="h-5 w-5 text-brand" /> Room-by-room photo scope</li>
        <li className="flex items-center gap-3"><Radio className="h-5 w-5 text-brand" /> Live before/after feed &amp; chat</li>
        <li className="flex items-center gap-3"><ShieldCheck className="h-5 w-5 text-brand" /> Transparent price before you book</li>
      </ul>

      <div className="mt-auto space-y-3 pt-10">
        <p className="text-center text-xs font-semibold uppercase tracking-wider text-ink-3">Demo — pick a side</p>
        <Button size="lg" full loading={busy === "customer"} disabled={!!busy} onClick={() => go("customer")}>
          <Home className="h-5 w-5" /> Continue as Customer
        </Button>
        <Button size="lg" full variant="dark" loading={busy === "crew"} disabled={!!busy} onClick={() => go("crew")}>
          <Truck className="h-5 w-5" /> Continue as Cleaning Crew
        </Button>
        <ErrorNote>{error}</ErrorNote>
        <p className="text-center text-xs text-ink-3">
          Tip: open the Customer view on your phone and the Crew view on another device to watch updates sync live.
        </p>
      </div>
    </div>
  );
}
