"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, supabase, type DemoAccount } from "@/lib/supabase";
import type { Profile } from "@/lib/types";
import { useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import { Button, Card } from "@/components/ui";

interface AuthCtx {
  session: Session | null;
  profile: Profile | null;
  loading: boolean;
  signInDemo: (account: DemoAccount) => Promise<void>;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const profileVersion = useRef(0);
  const currentUid = useRef<string | undefined>(undefined);
  const uid = session?.user.id;

  useEffect(() => {
    try {
      const { data } = supabase().auth.onAuthStateChange((_event, next) => {
        // The auth callback runs under a lock. Fetch the profile after React receives the session.
        if (currentUid.current !== next?.user.id) {
          profileVersion.current++;
          currentUid.current = next?.user.id;
          setProfile(null);
          setProblem(null);
        }
        setSession(next);
        setInitializing(false);
      });
      return () => data.subscription.unsubscribe();
    } catch (error) {
      setProblem(errMsg(error));
      setInitializing(false);
    }
  }, [attempt]);

  const refreshProfile = useCallback(async () => {
    if (!uid) return;
    const version = ++profileVersion.current;
    try {
      const { data, error } = await supabase().from("profiles").select("*").eq("id", uid).single();
      if (error || !data) throw error ?? new Error("Account profile unavailable");
      if (profileVersion.current === version) {
        setProfile(data as Profile);
        setProblem(null);
      }
    } catch (error) {
      if (profileVersion.current === version) setProblem(errMsg(error));
    }
  }, [uid]);

  useEffect(() => {
    void refreshProfile();
  }, [refreshProfile, attempt]);
  useRealtime(uid ? [{ table: "profiles", filter: `id=eq.${uid}` }] : [], refreshProfile, [uid]);

  const signInDemo = useCallback(async (account: DemoAccount) => {
    setSwitching(true);
    try {
      const { error } = await supabase().auth.signInWithPassword({
        email: DEMO_ACCOUNTS[account].email,
        password: DEMO_PASSWORD,
      });
      if (error) throw error;
    } finally {
      setSwitching(false);
    }
  }, []);

  const signOut = useCallback(async () => {
    const { error } = await supabase().auth.signOut({ scope: "local" });
    if (error) throw error;
  }, []);

  if (problem && (!profile || profile.id !== uid)) {
    return (
      <main className="mx-auto flex min-h-dvh max-w-md items-center p-5">
        <Card className="w-full space-y-3 p-5">
          <h1 className="text-xl font-bold">ClearSweep couldn’t connect</h1>
          <p role="alert" className="break-words text-sm text-ink-2">{problem}</p>
          <Button onClick={() => { setProblem(null); setInitializing(true); setAttempt(n => n + 1); }}>Try again</Button>
          {session && <Button variant="ghost" onClick={() => signOut().catch(e => setProblem(errMsg(e)))}>Sign out</Button>}
        </Card>
      </main>
    );
  }
  const loading = initializing || switching || (!!uid && profile?.id !== uid);
  return <Ctx.Provider value={{ session, profile, loading, signInDemo, signOut, refreshProfile }}>{children}</Ctx.Provider>;
}

export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useAuth must be used inside <AuthProvider>");
  return c;
}
