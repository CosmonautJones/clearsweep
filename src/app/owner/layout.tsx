"use client";

import { LayoutDashboard, MapPinned, ReceiptText, Tags, Users } from "lucide-react";
import { AppShell } from "@/components/AppShell";
// Registers the Back / Forward listener the Jobs list uses to restore its scroll position.
import "@/lib/navKind";

export default function OwnerLayout({ children }: { children: React.ReactNode }) {
  return (
    <AppShell
      role="owner"
      wide
      nav={[
        { href: "/owner", label: "Overview", icon: LayoutDashboard, prefix: false },
        { href: "/owner/pricing", label: "Pricing", icon: Tags },
        { href: "/owner/hubs", label: "Hubs", icon: MapPinned },
        { href: "/owner/crew", label: "Crew", icon: Users },
        { href: "/owner/jobs", label: "Jobs", icon: ReceiptText },
      ]}
    >
      {children}
    </AppShell>
  );
}
