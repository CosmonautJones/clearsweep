"use client";

import { createContext, useCallback, useContext, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, supabase } from "@/lib/supabase";
import type { Profile, Role } from "@/lib/types";
import { useRealtime } from "@/lib/realtime";

interface AuthCtx {
  session: Session | null;
  profile: Profile | null;
  loading: boolean;
  /** One-tap demo login (signs out of the other role first). */
  signInDemo: (role: Role) => Promise<void>;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  const loadProfile = useCallback(async (uid: string | undefined) => {
    if (!uid) {
      setProfile(null);
      return;
    }
    const { data } = await supabase().from("profiles").select("*").eq("id", uid).single();
    setProfile((data as Profile) ?? null);
  }, []);

  useEffect(() => {
    const sb = supabase();
    sb.auth.getSession().then(async ({ data }) => {
      setSession(data.session);
      await loadProfile(data.session?.user.id);
      setLoading(false);
    });
    const { data: sub } = sb.auth.onAuthStateChange((_e, s) => {
      setSession(s);
      loadProfile(s?.user.id);
    });
    return () => sub.subscription.unsubscribe();
  }, [loadProfile]);

  // Credits / subscription change server-side (e.g. when a crew completes a job) — keep live.
  const uid = session?.user.id;
  useRealtime(uid ? [{ table: "profiles", filter: `id=eq.${uid}` }] : [], () => loadProfile(uid), [uid]);

  const signInDemo = useCallback(
    async (role: Role) => {
      const sb = supabase();
      setLoading(true);
      await sb.auth.signOut({ scope: "local" });
      const { data, error } = await sb.auth.signInWithPassword({
        email: DEMO_ACCOUNTS[role].email,
        password: DEMO_PASSWORD,
      });
      if (error) {
        setLoading(false);
        throw error;
      }
      setSession(data.session);
      await loadProfile(data.user?.id);
      setLoading(false);
    },
    [loadProfile],
  );

  const signOut = useCallback(async () => {
    await supabase().auth.signOut({ scope: "local" });
    setSession(null);
    setProfile(null);
  }, []);

  const refreshProfile = useCallback(() => loadProfile(session?.user.id), [loadProfile, session]);

  return (
    <Ctx.Provider value={{ session, profile, loading, signInDemo, signOut, refreshProfile }}>
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useAuth must be used inside <AuthProvider>");
  return c;
}
