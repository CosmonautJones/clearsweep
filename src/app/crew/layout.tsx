"use client";

import { Radar, Briefcase, Wallet } from "lucide-react";
import { AppShell } from "@/components/AppShell";

export default function CrewLayout({ children }: { children: React.ReactNode }) {
  return (
    <AppShell
      role="crew"
      nav={[
        { href: "/crew", label: "Radar", icon: Radar, prefix: false },
        { href: "/crew/jobs", label: "My Jobs", icon: Briefcase },
        { href: "/crew/earnings", label: "Earnings", icon: Wallet },
      ]}
    >
      {children}
    </AppShell>
  );
}
