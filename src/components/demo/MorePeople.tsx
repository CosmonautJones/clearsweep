"use client";

// Demo only (0.8.1): the "More people" part of the header's "Switch demo role" menu — simulated
// cleaners and customers from `demo_cast()`. AppShell renders the role switcher only when the app is
// not live, and the loader below is compiled down to "no people" in a live build, so nothing here can
// run on the live site.
import { useEffect, useState } from "react";
import clsx from "clsx";
import { Ban, CalendarCheck, CalendarDays, Check, Eye, HandCoins, Home, Loader2, Paintbrush, Repeat, Sprout, Star, Trophy, Truck } from "lucide-react";
import { supabase } from "@/lib/supabase";
import { parseCast, type CastMember, type CastTag } from "@/lib/demoCast";

const TAG_ICON: Record<CastTag, React.ComponentType<{ className?: string }>> = {
  busiest_cleaner: Trophy,
  cleaner_today: CalendarCheck,
  new_cleaner: Sprout,
  plan_member: Repeat,
  touch_up: Paintbrush,
  review_waiting: Eye,
  scope_change: HandCoins,
  upcoming: CalendarDays,
  cancelled: Ban,
  regular: Star,
};

// The env check is inlined at build time, so a live build keeps only the first branch: no call to
// `demo_cast` exists in it at all. A database without the function (or without simulated people)
// answers with an error or an empty list; both mean "no section".
const loadCast: () => Promise<CastMember[]> =
  process.env.NEXT_PUBLIC_APP_MODE === "live"
    ? async () => []
    : async () => {
        try {
          const { data, error } = await supabase().rpc("demo_cast");
          return error ? [] : parseCast(data);
        } catch {
          return [];
        }
      };

let lastCast: CastMember[] = [];

/** The simulated people on offer. Asked for when the menu opens; the last answer shows meanwhile. */
export function useDemoCast(enabled: boolean): CastMember[] {
  const [cast, setCast] = useState<CastMember[]>(lastCast);
  useEffect(() => {
    if (!enabled || process.env.NEXT_PUBLIC_APP_MODE === "live") return;
    let alive = true;
    void loadCast().then((c) => {
      lastCast = c;
      if (alive) setCast(c);
    });
    return () => {
      alive = false;
    };
  }, [enabled]);
  return cast;
}

/** The section itself: nothing at all when the cast is empty. */
export function MorePeople({
  cast,
  currentEmail,
  switchingEmail,
  onPick,
}: {
  cast: CastMember[];
  /** The simulated person the demo is being viewed as, if any. */
  currentEmail: string | null;
  switchingEmail: string | null;
  onPick: (person: CastMember) => void;
}) {
  // Inlined at build time: in a live build this component is an empty function.
  if (process.env.NEXT_PUBLIC_APP_MODE === "live") return null;
  if (!cast.length) return null;
  return (
    <div role="group" aria-label="More people" className="mt-1 border-t border-line pt-1">
      <p className="px-3 pb-0.5 pt-1.5 text-[11px] font-bold uppercase tracking-wider text-ink-3">More people</p>
      <p className="px-3 pb-1 text-[11px] leading-snug text-ink-3">Simulated cleaners and customers with six months of history.</p>
      {cast.map((p) => {
        const on = p.email === currentEmail;
        const Icon = (p.tag && TAG_ICON[p.tag]) || (p.role === "crew" ? Truck : Home);
        return (
          <button
            key={p.email}
            role="menuitemradio"
            aria-checked={on}
            disabled={!!switchingEmail}
            onClick={() => onPick(p)}
            className={clsx("flex w-full items-center gap-3 rounded-xl px-3 py-2 text-left hover:bg-surface-2 disabled:opacity-60", on && "bg-brand-soft/60")}
          >
            <span className={clsx("flex h-8 w-8 shrink-0 items-center justify-center rounded-full", on ? "bg-brand text-white" : "bg-surface-2 text-ink-2")}>
              {switchingEmail === p.email ? <Loader2 className="h-4 w-4 animate-spin" /> : <Icon className="h-4 w-4" />}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-bold">{p.name}</span>
              {/* Up to two lines: the description is what tells these people apart. */}
              <span className="line-clamp-2 text-xs leading-snug text-ink-3">{p.description}</span>
            </span>
            {on && <Check className="h-4 w-4 shrink-0 text-brand" />}
          </button>
        );
      })}
    </div>
  );
}
