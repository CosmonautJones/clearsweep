"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/providers/AuthProvider";
import { afterAuthPath, invitePath } from "@/lib/authLogic";
import { forgetInvite, pendingInvite } from "./pendingInvite";

/**
 * For the signed-out screens (/login, /signup, /forgot-password): once someone is signed in, send
 * them on — to `next` when it's allowed, to an invite they opened earlier, else to their role home.
 * Returns true while the page should show a loader instead of its form.
 */
export function useAuthRedirect(next?: string | null): boolean {
  const { session, profile, loading, recovering } = useAuth();
  const router = useRouter();
  const role = profile?.role;

  useEffect(() => {
    if (loading || !session || !role || recovering) return;
    let target = next ?? null;
    if (!target) {
      const token = pendingInvite();
      // Only a customer account can accept an invite; anyone else just goes home.
      if (token && role === "customer") target = invitePath(token);
      else if (token) forgetInvite();
    }
    router.replace(afterAuthPath(role, target));
  }, [loading, session, role, recovering, next, router]);

  return loading || !!session;
}
