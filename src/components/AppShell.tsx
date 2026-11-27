"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Sparkles, Repeat2 } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { APP_VERSION } from "@/lib/version";
import { PageLoader } from "@/components/ui";
import { DemoMenu } from "@/components/demo/DemoMenu";
import type { Role } from "@/lib/types";

export interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** Match nested routes too (default true). */
  prefix?: boolean;
}

/**
 * Role-guarded app frame: sticky header (brand, version, role switcher, demo menu),
 * scrollable content, thumb-friendly bottom nav.
 */
export function AppShell({ role, nav, children }: { role: Role; nav: NavItem[]; children: React.ReactNode }) {
  const { session, profile, loading, signInDemo } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const [switching, setSwitching] = useState(false);

  useEffect(() => {
    if (loading) return;
    if (!session) router.replace("/");
    else if (profile && profile.role !== role) router.replace(profile.role === "crew" ? "/crew" : "/customer");
  }, [loading, session, profile, role, router]);

  const other: Role = role === "crew" ? "customer" : "crew";
  const switchRole = async () => {
    setSwitching(true);
    try {
      await signInDemo(other);
      router.replace(other === "crew" ? "/crew" : "/customer");
    } catch (e) {
      alert(`Couldn't switch to the ${other} account: ${e instanceof Error ? e.message : String(e)}`);
      router.replace("/");
    } finally {
      setSwitching(false);
    }
  };

  const ready = !loading && session && profile && profile.role === role;

  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col bg-surface">
      <header className="sticky top-0 z-[500] flex items-center justify-between border-b border-line/70 bg-white/95 px-4 py-2.5 backdrop-blur">
        <Link href={role === "crew" ? "/crew" : "/customer"} className="flex items-center gap-1.5">
          <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand text-white">
            <Sparkles className="h-4 w-4" />
          </span>
          <span className="text-[17px] font-extrabold tracking-tight">ClearSweep</span>
          <span className="ml-1 rounded-md bg-surface-2 px-1.5 py-0.5 text-[10px] font-semibold text-ink-3">v{APP_VERSION}</span>
        </Link>
        <div className="flex items-center gap-1">
          <button
            onClick={switchRole}
            disabled={switching}
            className="flex items-center gap-1 rounded-full bg-surface-2 px-3 py-1.5 text-xs font-semibold text-ink-2 hover:bg-line disabled:opacity-50"
            title={`Switch to ${other} view`}
          >
            <Repeat2 className="h-3.5 w-3.5" />
            {role === "crew" ? "Crew" : "Customer"}
          </button>
          <DemoMenu />
        </div>
      </header>

      <main className="flex-1 px-4 pb-28 pt-3">{ready ? children : <PageLoader />}</main>

      <nav className="fixed bottom-0 left-1/2 z-[500] w-full max-w-md -translate-x-1/2 border-t border-line bg-white pb-[env(safe-area-inset-bottom)]">
        <ul className="flex">
          {nav.map((n) => {
            const active = n.prefix === false ? pathname === n.href : pathname === n.href || pathname.startsWith(n.href + "/");
            const exactRoot = nav.some((o) => o !== n && o.href.startsWith(n.href + "/") && pathname.startsWith(o.href));
            const on = active && !exactRoot;
            const Icon = n.icon;
            return (
              <li key={n.href} className="flex-1">
                <Link
                  href={n.href}
                  className={clsx(
                    "flex flex-col items-center gap-0.5 py-2.5 text-[11px] font-semibold",
                    on ? "text-brand" : "text-ink-3",
                  )}
                >
                  <Icon className="h-6 w-6" />
                  {n.label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>
    </div>
  );
}
