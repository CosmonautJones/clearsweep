"use client";

import { Home, PlusCircle, ClipboardList } from "lucide-react";
import { AppShell } from "@/components/AppShell";

export default function CustomerLayout({ children }: { children: React.ReactNode }) {
  return (
    <AppShell
      role="customer"
      wide
      nav={[
        { href: "/customer", label: "Home", icon: Home, prefix: false },
        { href: "/customer/book", label: "Book", icon: PlusCircle },
        { href: "/customer/jobs", label: "My Cleans", icon: ClipboardList },
      ]}
    >
      {children}
    </AppShell>
  );
}
