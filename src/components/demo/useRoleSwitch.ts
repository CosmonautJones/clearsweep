"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Briefcase, Home, Truck, Sparkles } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { DEMO_ACCOUNTS, homeFor, type DemoAccount } from "@/lib/supabase";
import { errMsg } from "@/lib/format";
import { demoViewer, type CastMember } from "@/lib/demoCast";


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
  const { signInDemo, signInDemoPerson, session, profile } = useAuth();
  const router = useRouter();
  const [switching, setSwitching] = useState<DemoAccount | null>(null);
  /** The simulated person being signed in to (their email), while it happens. */
  const [switchingPerson, setSwitchingPerson] = useState<string | null>(null);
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
  /** 0.8.1, demo only: sign in as a simulated person exactly like a seat, and land on their home. */
  const switchToPerson = async (person: CastMember) => {
    if (process.env.NEXT_PUBLIC_APP_MODE === "live") return; // compiled to a no-op in a live build
    setSwitchingPerson(person.email);
    try {
      await signInDemoPerson(person.email);
      router.replace(homeFor(person.role));
    } catch (e) {
      // Still signed in as before: say so and stay put.
      alert(`Couldn't view the demo as ${person.name}: ${errMsg(e)}`);
    } finally {
      setSwitchingPerson(null);
    }
  };
  // A seat is recognised by its own address: a simulated cleaner has the role "crew" too, and must
  // not show up as the Cleaning Crew seat. Someone who signed up on the demo keeps the old rule (their role).
  const viewer = demoViewer(session?.user.email, DEMO_ACCOUNTS);
  const current = viewer.kind === "seat" ? viewer.seat : viewer.kind === "simulated" ? null : profile?.role;
  /** Set while the demo is viewed as a simulated person. */
  const simulated = viewer.kind === "simulated" && session?.user.email ? { email: session.user.email.toLowerCase(), name: profile?.full_name ?? null, role: profile?.role ?? null } : null;
  return { switching, switchTo, current, switchingPerson, switchToPerson, simulated };
}
