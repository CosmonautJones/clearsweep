"use client";

import { Radar, Briefcase, Wallet } from "lucide-react";
import { AppShell } from "@/components/AppShell";
import { useAuth } from "@/components/providers/AuthProvider";
import { CrewPausedNotice } from "@/components/crew/CrewPaused";
import { isCrewPaused } from "@/lib/authLogic";

/** Deactivated crew see this on every crew screen; the radar additionally swaps out its feed. */
function PausedBanner() {
  const { profile } = useAuth();
  if (!isCrewPaused(profile)) return null;
  return (
    <div className="mb-3">
      <CrewPausedNotice />
    </div>
  );
}

export default function CrewLayout({ children }: { children: React.ReactNode }) {
  return (
    <AppShell
      role="crew"
      wide
      nav={[
        { href: "/crew", label: "Radar", icon: Radar, prefix: false },
        { href: "/crew/jobs", label: "My Jobs", icon: Briefcase },
        { href: "/crew/earnings", label: "Earnings", icon: Wallet },
      ]}
    >
      <PausedBanner />
      {children}
    </AppShell>
  );
}
