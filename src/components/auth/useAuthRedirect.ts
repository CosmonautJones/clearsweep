"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/components/providers/AuthProvider";
import { afterAuthPath, invitePath, normalizeEmail } from "@/lib/authLogic";
import { forgetInvite, pendingInvite } from "./pendingInvite";
import { forgetSignup, pendingSignup } from "./pendingSignup";

/**
 * For the signed-out screens (/login, /signup, /forgot-password): once someone is signed in, send
 * them on — to `next` when it's allowed, to an invite they opened earlier, else to their role home.
 * Returns true while the page should show a loader instead of its form.
 * `paused`: the page has something to say to the signed-in visitor first (see `confirmedView`).
 */
export function useAuthRedirect(next?: string | null, paused = false): boolean {
  const { session, profile, loading, recovering } = useAuth();
  const router = useRouter();
  const role = profile?.role;
  const email = session?.user.email;

  useEffect(() => {
    if (loading || !session || !role || recovering || paused) return;
    // The account that signed up on this device is now signed in: nothing left to confirm.
    const signedUp = pendingSignup();
    if (signedUp && email && normalizeEmail(email) === signedUp) forgetSignup();
    let target = next ?? null;
    if (!target) {
      const token = pendingInvite();
      // Only a customer account can accept an invite; anyone else just goes home.
      if (token && role === "customer") target = invitePath(token);
      else if (token) forgetInvite();
    }
    router.replace(afterAuthPath(role, target));
  }, [loading, session, role, recovering, next, router, paused, email]);

  return loading || (!!session && !paused);
}
