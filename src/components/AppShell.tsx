"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import clsx from "clsx";
import { Check, ChevronDown, Loader2, WifiOff } from "lucide-react";
import { BrandMark } from "@/components/brand/BrandMark";
import { useAuth } from "@/components/providers/AuthProvider";
import { APP_VERSION } from "@/lib/version";
import { homeFor, ROLE_INFO } from "@/lib/supabase";
import { PageLoader } from "@/components/ui";
import { DemoMenu } from "@/components/demo/DemoMenu";
import { AccountMenu } from "@/components/AccountMenu";
import { NotificationBell } from "@/components/notifications/NotificationBell";
import { IS_LIVE } from "@/lib/mode";
import { guardDecision } from "@/lib/authLogic";
import { OwnerTwoStepGate } from "@/components/auth/OwnerTwoStep";
import { ROLE_ICON, ROLE_SHORT as SHORT, ROLES, useRoleSwitch } from "@/components/demo/useRoleSwitch";
import { MorePeople, useDemoCast } from "@/components/demo/MorePeople";
import type { Role } from "@/lib/types";

export { homeFor };

export interface NavItem {
  href: string;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
  /** Match nested routes too (default true). */
  prefix?: boolean;
}

/** Compact header pill: tap → small menu listing Customer · Crew · Owner (current checked). */
function RoleSwitcher({ role }: { role: Role }) {
  const [open, setOpen] = useState(false);
  const { switching, switchTo, current, switchingPerson, switchToPerson, simulated } = useRoleSwitch();
  const box = useRef<HTMLDivElement>(null);
  // 0.8.1: simulated people to view the demo as. Asked for the first time the menu is opened.
  const [everOpened, setEverOpened] = useState(false);
  const cast = useDemoCast(everOpened);
  const busy = !!switching || !!switchingPerson;

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const Icon = ROLE_ICON[role];
  return (
    <div ref={box} className="relative">
      <button
        onClick={() => {
          setEverOpened(true);
          setOpen((o) => !o);
        }}
        disabled={busy}
        aria-haspopup="menu"
        aria-expanded={open}
        className="flex h-9 items-center gap-1 rounded-full bg-surface-2 px-3 text-xs font-bold text-ink-2 hover:bg-line disabled:opacity-50 max-[439px]:px-2.5 max-[359px]:px-2"
        title="Switch demo role"
        aria-label={`Switch demo role (now ${SHORT[switching ?? role]})`}
      >
        {busy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Icon className="h-3.5 w-3.5" />}
        {/* Icon-only under 440px so the header (logo, version, bell, role, menu) always fits on a phone. */}
        <span className="max-[439px]:sr-only">{SHORT[switching ?? role]}</span>
        <ChevronDown className={clsx("h-3.5 w-3.5 transition-transform", open && "rotate-180")} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute right-0 top-full z-[600] mt-2 max-h-[min(calc(100dvh-5rem),36rem)] w-64 max-w-[calc(100vw-1.5rem)] overflow-y-auto overscroll-contain rounded-2xl border border-line bg-card p-1.5 shadow-2xl animate-fade-in max-[359px]:-right-9"
        >
          {process.env.NEXT_PUBLIC_APP_MODE !== "live" && simulated && (
            <div role="status" className="mb-1 rounded-xl bg-amber-50 px-3 py-2 text-amber-950">
              <p className="text-[11px] font-bold uppercase tracking-wider text-amber-800">Viewing as</p>
              <p className="truncate text-sm font-bold">{simulated.name ?? "A simulated person"}</p>
              <p className="text-xs leading-snug text-amber-900">
                A simulated {simulated.role === "crew" ? "cleaner" : "customer"}. Pick one of the four demo seats below to go back.
              </p>
            </div>
          )}
          <p className="px-3 pb-1 pt-1.5 text-[11px] font-bold uppercase tracking-wider text-ink-3">View the demo as</p>
          {ROLES.map((r) => {
            const RI = ROLE_ICON[r];
            const on = r === current;
            return (
              <button
                key={r}
                role="menuitemradio"
                aria-checked={on}
                onClick={() => {
                  setOpen(false);
                  if (!on) switchTo(r);
                }}
                className={clsx(
                  "flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left hover:bg-surface-2",
                  on && "bg-brand-soft/60",
                )}
              >
                <span
                  className={clsx(
                    "flex h-8 w-8 shrink-0 items-center justify-center rounded-full",
                    on ? "bg-brand text-white" : "bg-surface-2 text-ink-2",
                  )}
                >
                  <RI className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block text-sm font-bold">{ROLE_INFO[r].label}</span>
                  <span className="block truncate text-xs text-ink-3">{ROLE_INFO[r].who}</span>
                </span>
                {on && <Check className="h-4 w-4 text-brand" />}
              </button>
            );
          })}
          <MorePeople
            cast={cast}
            currentEmail={simulated?.email ?? null}
            switchingEmail={switchingPerson}
            onPick={(person) => {
              setOpen(false);
              if (person.email !== simulated?.email) void switchToPerson(person);
            }}
          />
        </div>
      )}
    </div>
  );
}

/**
 * Role-guarded app frame: sticky header (brand, version, then the account menu in live mode or the
 * role switcher + demo menu in demo mode),
 * scrollable content, thumb-friendly bottom nav. `wide` lets dashboards (owner) grow on desktop;
 * from laptop width (lg) a wide shell moves the nav to a left rail so the page gets the full width.
 */
export function AppShell({
  role,
  nav,
  children,
  wide,
}: {
  role: Role;
  nav: NavItem[];
  children: React.ReactNode;
  wide?: boolean;
}) {
  const { session, profile, loading } = useAuth();
  const router = useRouter();
  const pathname = usePathname();
  const [offline, setOffline] = useState(false);

  useEffect(() => {
    const sync = () => setOffline(typeof navigator !== "undefined" && !navigator.onLine);
    sync();
    window.addEventListener("online", sync);
    window.addEventListener("offline", sync);
    return () => {
      window.removeEventListener("online", sync);
      window.removeEventListener("offline", sync);
    };
  }, []);

  // Role guard: one pure decision (authLogic.guardDecision) shared by /customer, /crew and /owner.
  const decision = guardDecision({
    loading,
    signedIn: !!session,
    role: profile?.role,
    required: role,
    live: IS_LIVE,
    path: pathname,
  });
  const redirectTo = decision.kind === "redirect" ? decision.to : null;
  useEffect(() => {
    if (redirectTo) router.replace(redirectTo);
  }, [redirectTo, router]);

  const ready = decision.kind === "allow";
  const width = wide ? "max-w-md md:max-w-3xl lg:max-w-6xl" : "max-w-md";

  return (
    <div className={clsx("mx-auto flex min-h-dvh flex-col bg-surface", width)}>
      <header className="sticky top-0 z-[500] flex items-center justify-between gap-2 border-b border-line/70 bg-card/95 px-4 py-2.5 backdrop-blur max-[359px]:gap-1.5 max-[359px]:px-2.5">
        <Link href={homeFor(role)} className={clsx("flex min-w-0 items-center gap-1.5", IS_LIVE && "min-h-10")} aria-label={`ScrubSite home, version ${APP_VERSION}`}>
          <BrandMark size={28} className="h-7 w-auto shrink-0" />
          <span className="truncate text-[17px] font-extrabold tracking-tight max-[359px]:text-[15px]">ScrubSite</span>
          <span className="shrink-0 rounded-md bg-surface-2 px-1.5 py-0.5 text-[10px] font-semibold text-ink-3 min-[360px]:ml-1">
            v{APP_VERSION}
          </span>
        </Link>
        <div className="flex shrink-0 items-center gap-1 max-[359px]:gap-0">
          <NotificationBell />
          {IS_LIVE ? (
            <AccountMenu />
          ) : (
            <>
              <RoleSwitcher role={role} />
              <DemoMenu />
            </>
          )}
        </div>
      </header>

      <div className={clsx("flex flex-1 flex-col", wide && "lg:flex-row-reverse")}>
        <main className={clsx("flex-1 px-4 pb-28 pt-3", wide && "lg:min-w-0 lg:px-8 lg:pb-10")}>
          {offline && (
            <div role="status" className="mb-3 flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-semibold text-amber-900">
              <WifiOff className="h-4 w-4 shrink-0" />
              <span>You&apos;re offline. Reconnect to sync changes or upload photos.</span>
            </div>
          )}
          {!ready ? <PageLoader /> : role === "owner" && IS_LIVE ? <OwnerTwoStepGate>{children}</OwnerTwoStepGate> : children}
        </main>

        <nav
          aria-label="Main navigation"
          className={clsx(
            "fixed bottom-0 left-1/2 z-[500] w-full -translate-x-1/2 border-t border-line bg-card pb-[env(safe-area-inset-bottom)]",
            width,
            wide &&
              "lg:sticky lg:top-[60px] lg:left-auto lg:bottom-auto lg:z-auto lg:h-[calc(100dvh-60px)] lg:w-56 lg:max-w-none lg:shrink-0 lg:translate-x-0 lg:self-start lg:border-r lg:border-t-0 lg:bg-surface lg:pb-0 lg:pt-4",
          )}
        >
          <ul className={clsx("flex", wide && "lg:flex-col lg:gap-1 lg:px-3")}>
            {nav.map((n) => {
              const active = n.prefix === false ? pathname === n.href : pathname === n.href || pathname.startsWith(n.href + "/");
              const exactRoot = nav.some((o) => o !== n && o.href.startsWith(n.href + "/") && pathname.startsWith(o.href));
              const on = active && !exactRoot;
              const Icon = n.icon;
              return (
                <li key={n.href} className="flex-1">
                  <Link
                    href={n.href}
                    aria-current={on ? "page" : undefined}
                    className={clsx(
                      "flex flex-col items-center gap-0.5 py-2.5 text-[11px] font-semibold",
                      on ? "text-brand" : "text-ink-3",
                      wide && "lg:flex-row lg:gap-3 lg:rounded-xl lg:px-3 lg:py-2.5 lg:text-sm lg:hover:bg-surface-2",
                      wide && on && "lg:bg-brand-soft",
                    )}
                  >
                    <Icon className={clsx("h-6 w-6", wide && "lg:h-5 lg:w-5")} />
                    <span className="max-w-full truncate px-0.5">{n.label}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </nav>
      </div>
    </div>
  );
}
