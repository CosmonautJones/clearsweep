"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Briefcase, Home, Truck } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { homeFor } from "@/lib/supabase";
import { errMsg } from "@/lib/format";
import type { Role } from "@/lib/types";

export const ROLES: Role[] = ["customer", "crew", "owner"];
export const ROLE_ICON: Record<Role, React.ComponentType<{ className?: string }>> = {
  customer: Home,
  crew: Truck,
  owner: Briefcase,
};
export const ROLE_SHORT: Record<Role, string> = { customer: "Customer", crew: "Crew", owner: "Owner" };

/** Switch the demo account (signs in as that role) and route to its home. Shared by the header switcher and DemoMenu. */
export function useRoleSwitch() {
  const { signInDemo } = useAuth();
  const router = useRouter();
  const [switching, setSwitching] = useState<Role | null>(null);
  const switchTo = async (to: Role) => {
    setSwitching(to);
    try {
      await signInDemo(to);
      router.replace(homeFor(to));
    } catch (e) {
      alert(`Couldn't switch to the ${ROLE_SHORT[to]} account: ${errMsg(e)}`);
      router.replace("/");
    } finally {
      setSwitching(null);
    }
  };
  return { switching, switchTo };
}
