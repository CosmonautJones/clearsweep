"use client";

import { useEffect, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import { CheckCircle2, MailWarning, ShieldCheck, Truck, UserX } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { AuthFrame, ButtonLink, StatusPanel } from "@/components/auth/AuthUI";
import { forgetInvite, rememberInvite } from "@/components/auth/pendingInvite";
import { useInviteInfo } from "@/components/auth/useInviteInfo";
import { Button, Card, ErrorNote, PageLoader } from "@/components/ui";
import { supabase } from "@/lib/supabase";
import { homeFor, invitePath, inviteView, rpcErrorMessage } from "@/lib/authLogic";
import { errMsg } from "@/lib/format";

export default function InvitePage() {
  const { token: raw } = useParams<{ token: string }>();
  const token = (Array.isArray(raw) ? raw[0] : raw)?.toLowerCase() ?? "";
  const router = useRouter();
  const { session, profile, loading, signOut, refreshProfile } = useAuth();
  const { lookup, retry } = useInviteInfo(token, session?.user.email ?? null);

  const [joining, setJoining] = useState(false);
  const [joined, setJoined] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);

  useEffect(() => setConfirmed(new URLSearchParams(window.location.search).get("confirmed") === "1"), []);

  const info = lookup.state === "done" ? lookup.info : null;
  const view = info
    ? inviteView({ valid: info.valid, emailMatches: info.email_matches, sessionEmail: session?.user.email, role: profile?.role })
    : null;

  // Keep the invite across sign-up → email confirmation → login; drop it once it can't be used here.
  useEffect(() => {
    if (!view || joined) return;
    if (view === "signed_out" || view === "ready") rememberInvite(token);
    else forgetInvite();
  }, [view, token, joined]);

  if (loading || lookup.state === "loading" || joined) return <PageLoader />;

  if (lookup.state === "error") {
    return (
      <AuthFrame title="Crew invite" subtitle="BrightClean crew access.">
        <Card className="space-y-4 p-5">
          <ErrorNote>{lookup.message}</ErrorNote>
          <Button full onClick={retry}>
            Try again
          </Button>
        </Card>
      </AuthFrame>
    );
  }

  // 1.9.0: the lookup shows a hint of the invited address (p•••@example.com), never the whole one.
  const sentTo = info?.email ?? info?.email_hint ?? "";
  const name = info?.first_name ?? null;
  const me = session?.user.email ?? "";

  const join = async () => {
    setJoining(true);
    setError(null);
    try {
      const { error: e } = await supabase().rpc("accept_crew_invite", { p_token: token });
      if (e) throw e;
      setJoined(true);
      forgetInvite();
      await refreshProfile();
      router.replace("/crew");
    } catch (e) {
      setJoined(false);
      setError(rpcErrorMessage(e, "We couldn't add you to the crew. Please try again."));
      setJoining(false);
    }
  };

  const switchAccount = async () => {
    setSigningOut(true);
    setError(null);
    try {
      await signOut();
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSigningOut(false);
    }
  };

  if (view === "invalid") {
    return (
      <AuthFrame title="Invite not available" subtitle="BrightClean crew access.">
        <Card className="space-y-4 p-5">
          <StatusPanel icon={<UserX className="h-7 w-7" />} title="This invite is no longer valid" tone="muted">
            <p>It may have expired, been replaced, or already been used.</p>
            <p>Ask BrightClean to send you a new invite link.</p>
          </StatusPanel>
          <ButtonLink href={session ? homeFor(profile?.role) : "/"} size="md" variant="secondary">
            {session ? "Back to my account" : "Go to ScrubSite"}
          </ButtonLink>
        </Card>
      </AuthFrame>
    );
  }

  if (view === "already_crew") {
    return (
      <AuthFrame title="You're on the crew" subtitle="BrightClean crew access.">
        <Card className="space-y-4 p-5">
          <StatusPanel icon={<CheckCircle2 className="h-7 w-7" />} title="This account is already crew">
            <p>There&apos;s nothing more to accept.</p>
          </StatusPanel>
          <ButtonLink href="/crew" size="md">
            Open the crew app
          </ButtonLink>
        </Card>
      </AuthFrame>
    );
  }

  if (view === "wrong_email" || view === "not_eligible") {
    return (
      <AuthFrame title="Crew invite" subtitle="This invite belongs to a different account.">
        <Card className="space-y-4 p-5">
          <StatusPanel icon={<MailWarning className="h-7 w-7" />} title="Sign in with the invited email" tone="muted">
            {view === "wrong_email" ? (
              <>
                <p>
                  This invite was sent to <strong className="[overflow-wrap:anywhere] text-ink">{sentTo}</strong>.
                </p>
                <p>
                  You&apos;re signed in as <strong className="[overflow-wrap:anywhere] text-ink">{me}</strong>.
                </p>
              </>
            ) : (
              <p>Owner accounts can&apos;t join as crew. Use a separate email for crew work.</p>
            )}
          </StatusPanel>
          {confirmed && view === "wrong_email" && (
            <p role="status" className="flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2.5 text-sm font-medium text-emerald-900">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>Your email is confirmed. Switch to that account to finish joining the crew.</span>
            </p>
          )}
          {view === "wrong_email" && (
            <p className="text-center text-sm text-ink-3">Switching signs this browser out, then you can log in or sign up with the invited email.</p>
          )}
          <ErrorNote>{error}</ErrorNote>
          <Button full loading={signingOut} onClick={switchAccount}>
            Switch account
          </Button>
          <ButtonLink href={homeFor(profile?.role)} size="md" variant="secondary">
            Back to my account
          </ButtonLink>
        </Card>
      </AuthFrame>
    );
  }

  const next = encodeURIComponent(invitePath(token));
  return (
    <AuthFrame
      title="Join the BrightClean crew"
      subtitle={name ? `${name}, BrightClean invited you to clean with ScrubSite.` : "BrightClean invited you to clean with ScrubSite."}
    >
      <Card className="space-y-4 p-5">
        <div className="flex items-center gap-3 rounded-2xl bg-surface-2 p-3.5">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-ink text-on-ink">
            <Truck className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Invited by BrightClean</p>
            <p className="truncate text-[15px] font-extrabold">{name ?? "Crew member"}</p>
            <p className="[overflow-wrap:anywhere] text-sm text-ink-2">{sentTo}</p>
          </div>
        </div>

        {view === "ready" ? (
          <>
            <p className="flex items-start gap-2 text-sm text-ink-2">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-brand" />
              <span>You&apos;ll see open jobs near you, claim them, and get paid through BrightClean.</span>
            </p>
            <ErrorNote>{error}</ErrorNote>
            <Button size="lg" full loading={joining} onClick={join} className="whitespace-nowrap max-[359px]:px-3 max-[359px]:text-[15px]">
              Join the BrightClean crew
            </Button>
          </>
        ) : (
          <>
            {confirmed ? (
              <p role="status" className="flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2.5 text-sm font-medium text-emerald-900">
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
                <span>Email confirmed. Log in to finish joining.</span>
              </p>
            ) : (
              <p className="text-sm text-ink-2">Create your account with the invited email, or log in if you already have one.</p>
            )}
            {confirmed ? (
              <ButtonLink href={`/login?next=${next}${info?.email ? `&email=${encodeURIComponent(info.email)}` : ""}`}>Log in to join</ButtonLink>
            ) : (
              <>
                <ButtonLink href={`/signup?invite=${token}`}>Create my account</ButtonLink>
                <ButtonLink href={`/login?next=${next}${info?.email ? `&email=${encodeURIComponent(info.email)}` : ""}`} variant="outline">
                  I already have an account
                </ButtonLink>
              </>
            )}
          </>
        )}
      </Card>
    </AuthFrame>
  );
}
