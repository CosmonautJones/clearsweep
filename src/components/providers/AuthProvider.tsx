"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import type { Session } from "@supabase/supabase-js";
import { DEMO_ACCOUNTS, DEMO_PASSWORD, supabase, type DemoAccount } from "@/lib/supabase";
import type { Profile } from "@/lib/types";
import { useRealtime } from "@/lib/realtime";
import { errMsg } from "@/lib/format";
import { IS_LIVE } from "@/lib/mode";
import { isDemoEmail } from "@/lib/demoCast";
import { rememberRole } from "@/lib/roleCookie";
import { authErrorMessage, inviteTokenFromPath, invitePath, normalizeEmail, rpcErrorMessage } from "@/lib/authLogic";
import { Button, Card } from "@/components/ui";

export interface SignUpInput {
  email: string;
  password: string;
  fullName: string;
  phone: string;
  /** Crew invite token: the confirmation email then returns to the invite page instead of /login. */
  inviteToken?: string | null;
}

interface AuthCtx {
  session: Session | null;
  profile: Profile | null;
  loading: boolean;
  /** True after the user arrived through a password-reset email and hasn't chosen a new password yet. */
  recovering: boolean;
  signInDemo: (account: DemoAccount) => Promise<void>;
  /** Demo only (0.8.1): sign in as a simulated person from `demo_cast()`, the same way as a seat. */
  signInDemoPerson: (email: string) => Promise<void>;
  signIn: (email: string, password: string) => Promise<void>;
  /** Resolves `needsConfirmation: true` when the user must open the emailed link before logging in. */
  signUp: (input: SignUpInput) => Promise<{ needsConfirmation: boolean }>;
  resendConfirmation: (email: string, inviteToken?: string | null) => Promise<void>;
  sendPasswordReset: (email: string) => Promise<void>;
  updatePassword: (password: string) => Promise<void>;
  signOut: () => Promise<void>;
  refreshProfile: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

/** Where the sign-up confirmation email sends people back to. */
function confirmRedirect(inviteToken?: string | null) {
  const token = inviteTokenFromPath(inviteToken ? invitePath(inviteToken) : null);
  return `${window.location.origin}${token ? invitePath(token) : "/login"}?confirmed=1`;
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [initializing, setInitializing] = useState(true);
  const [switching, setSwitching] = useState(false);
  const [recovering, setRecovering] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const profileVersion = useRef(0);
  const currentUid = useRef<string | undefined>(undefined);
  const uid = session?.user.id;
  const router = useRouter();
  const pathname = usePathname();

  useEffect(() => {
    try {
      const { data } = supabase().auth.onAuthStateChange((event, next) => {
        // The auth callback runs under a lock. Fetch the profile after React receives the session.
        if (currentUid.current !== next?.user.id) {
          profileVersion.current++;
          currentUid.current = next?.user.id;
          // The page guard's role hint belongs to the old account: drop it until the new profile loads.
          rememberRole(null);
          setProfile(null);
          setProblem(null);
        }
        if (event === "PASSWORD_RECOVERY") setRecovering(true);
        else if (event === "SIGNED_OUT" || event === "USER_UPDATED") setRecovering(false);
        setSession(next);
        setInitializing(false);
      });
      return () => data.subscription.unsubscribe();
    } catch (error) {
      setProblem(errMsg(error));
      setInitializing(false);
    }
  }, [attempt]);

  // A reset link always ends on the new-password screen, wherever Supabase dropped the user.
  useEffect(() => {
    if (recovering && pathname !== "/reset-password") router.replace("/reset-password");
  }, [recovering, pathname, router]);

  const refreshProfile = useCallback(async () => {
    if (!uid) return;
    const version = ++profileVersion.current;
    try {
      const { data, error } = await supabase().from("profiles").select("*").eq("id", uid).single();
      if (error || !data) throw error ?? new Error("Account profile unavailable");
      if (profileVersion.current === version) {
        // Written before React re-renders, so a redirect that follows already sees the new role.
        rememberRole((data as Profile).role);
        setProfile(data as Profile);
        setProblem(null);
      }
    } catch (error) {
      // Live customers get a plain sentence; the demo keeps the raw message for debugging.
      if (profileVersion.current === version)
        setProblem(IS_LIVE ? rpcErrorMessage(error, "We couldn't load your account. Please try again.") : errMsg(error));
    }
  }, [uid]);

  useEffect(() => {
    void refreshProfile();
  }, [refreshProfile, attempt]);
  useRealtime(uid ? [{ table: "profiles", filter: `id=eq.${uid}` }] : [], refreshProfile, [uid]);

  const signInDemo = useCallback(async (account: DemoAccount) => {
    if (IS_LIVE) throw new Error("Demo accounts are not available here.");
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

  const signInDemoPerson = useCallback(async (email: string) => {
    // Never on the live site, and never for an address outside the demo's own domain.
    if (process.env.NEXT_PUBLIC_APP_MODE === "live" || !isDemoEmail(email)) throw new Error("Demo accounts are not available here.");
    setSwitching(true);
    try {
      const { error } = await supabase().auth.signInWithPassword({ email, password: DEMO_PASSWORD });
      if (error) throw error;
    } finally {
      setSwitching(false);
    }
  }, []);

  // The methods below reject with an Error whose message is already customer-friendly.
  const signIn = useCallback(async (email: string, password: string) => {
    try {
      const { error } = await supabase().auth.signInWithPassword({ email: normalizeEmail(email), password });
      if (error) throw error;
    } catch (e) {
      throw new Error(authErrorMessage(e));
    }
  }, []);

  const signUp = useCallback(async ({ email, password, fullName, phone, inviteToken }: SignUpInput) => {
    try {
      const { data, error } = await supabase().auth.signUp({
        email: normalizeEmail(email),
        password,
        options: {
          data: { full_name: fullName.trim(), phone },
          emailRedirectTo: confirmRedirect(inviteToken),
        },
      });
      if (error) throw error;
      return { needsConfirmation: !data.session };
    } catch (e) {
      throw new Error(authErrorMessage(e));
    }
  }, []);

  const resendConfirmation = useCallback(async (email: string, inviteToken?: string | null) => {
    try {
      const { error } = await supabase().auth.resend({
        type: "signup",
        email: normalizeEmail(email),
        options: { emailRedirectTo: confirmRedirect(inviteToken) },
      });
      if (error) throw error;
    } catch (e) {
      throw new Error(authErrorMessage(e));
    }
  }, []);

  const sendPasswordReset = useCallback(async (email: string) => {
    try {
      const { error } = await supabase().auth.resetPasswordForEmail(normalizeEmail(email), {
        redirectTo: `${window.location.origin}/reset-password`,
      });
      if (error) throw error;
    } catch (e) {
      throw new Error(authErrorMessage(e));
    }
  }, []);

  const updatePassword = useCallback(async (password: string) => {
    try {
      const { error } = await supabase().auth.updateUser({ password });
      if (error) throw error;
      setRecovering(false);
    } catch (e) {
      throw new Error(authErrorMessage(e));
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
          <h1 className="text-xl font-bold">ScrubSite couldn’t connect</h1>
          <p role="alert" className="break-words text-sm text-ink-2">{problem}</p>
          <Button onClick={() => { setProblem(null); setInitializing(true); setAttempt(n => n + 1); }}>Try again</Button>
          {session && <Button variant="ghost" onClick={() => signOut().catch(e => setProblem(errMsg(e)))}>Sign out</Button>}
        </Card>
      </main>
    );
  }
  const loading = initializing || switching || (!!uid && profile?.id !== uid);
  return (
    <Ctx.Provider
      value={{
        session,
        profile,
        loading,
        recovering,
        signInDemo,
        signInDemoPerson,
        signIn,
        signUp,
        resendConfirmation,
        sendPasswordReset,
        updatePassword,
        signOut,
        refreshProfile,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const c = useContext(Ctx);
  if (!c) throw new Error("useAuth must be used inside <AuthProvider>");
  return c;
}
