"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Briefcase, Home, Truck, Sparkles } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { DEMO_ACCOUNTS, homeFor, type DemoAccount } from "@/lib/supabase";
import { errMsg } from "@/lib/format";


export const ROLES: DemoAccount[] = ["customer", "newcomer", "crew", "owner"];
export const ROLE_ICON: Record<DemoAccount, React.ComponentType<{ className?: string }>> = {
  customer: Home,
  newcomer: Sparkles,
  crew: Truck,
  owner: Briefcase,
};
export const ROLE_SHORT: Record<DemoAccount, string> = { newcomer: "Customer", customer: "Customer", crew: "Crew", owner: "Owner" };

/** Switch the demo account (signs in as that role) and route to its home. Shared by the header switcher and DemoMenu. */
export function useRoleSwitch() {
  const { signInDemo, session, profile } = useAuth();
  const router = useRouter();
  const [switching, setSwitching] = useState<DemoAccount | null>(null);
  const switchTo = async (to: DemoAccount) => {
    setSwitching(to);
    try {
      await signInDemo(to);
      router.replace(homeFor(to === "newcomer" ? "customer" : to));
    } catch (e) {
      alert(`Couldn't switch to the ${ROLE_SHORT[to]} account: ${errMsg(e)}`);
      router.replace("/");
    } finally {
      setSwitching(null);
    }
  };
  const current = session?.user.email === DEMO_ACCOUNTS.newcomer.email ? "newcomer" : profile?.role;
  return { switching, switchTo, current };
}
