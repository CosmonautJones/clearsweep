"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { CheckCircle2, UsersRound } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { AuthFrame, PasswordField, StatusPanel, TextField, TextLink } from "@/components/auth/AuthUI";
import { pendingSignup } from "@/components/auth/pendingSignup";
import { useAuthRedirect } from "@/components/auth/useAuthRedirect";
import { Button, Card, ErrorNote, PageLoader } from "@/components/ui";
import { authLinkError, confirmedView, emailError, inviteTokenFromPath, safeNext } from "@/lib/authLogic";
import { errMsg } from "@/lib/format";

const NOT_CONFIRMED = /confirm your email/i;

function LoginForm() {
  const params = useSearchParams();
  const next = safeNext(params.get("next"));
  const inviteToken = inviteTokenFromPath(next);
  const presetEmail = params.get("email")?.trim() ?? "";
  const lockEmail = !!inviteToken && !emailError(presetEmail);
  const confirmed = params.get("confirmed") === "1";

  const { session, signIn, signOut, resendConfirmation } = useAuth();
  // A confirmation link opened in a browser that is signed in to another account: say so before going anywhere.
  const [signedUpHere] = useState(() => pendingSignup());
  const [stay, setStay] = useState(false);
  const [switching, setSwitching] = useState(false);
  const other = confirmedView({
    confirmedParam: confirmed,
    sessionEmail: session?.user.email,
    sessionConfirmedAt: session?.user.email_confirmed_at,
    pendingEmail: signedUpHere,
  });
  const held = other.kind === "other_account" && !stay;
  const redirecting = useAuthRedirect(next, held);

  const [email, setEmail] = useState(presetEmail);
  const [password, setPassword] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<string | null>(null);
  const [resend, setResend] = useState<"idle" | "sending" | "sent">("idle");

  useEffect(() => setLinkError(authLinkError(window.location.search, window.location.hash)), []);

  if (redirecting) return <PageLoader />;

  if (other.kind === "other_account" && held) {
    const switchAccount = async () => {
      setSwitching(true);
      setError(null);
      try {
        // Sign out here only; the form underneath then asks for the confirmed account's password.
        if (other.confirmed) setEmail(other.confirmed);
        await signOut();
      } catch (err) {
        setError(errMsg(err));
      } finally {
        setSwitching(false);
      }
    };
    return (
      <AuthFrame title="Email confirmed" subtitle="This browser is signed in to a different account.">
        <Card className="space-y-4 p-5">
          <StatusPanel icon={<UsersRound className="h-7 w-7" />} title="You're signed in as someone else">
            <p>
              {other.confirmed ? (
                <>
                  <strong className="[overflow-wrap:anywhere] text-ink">{other.confirmed}</strong> is confirmed and ready to use.
                </>
              ) : (
                "The email you just confirmed is ready to use."
              )}
            </p>
            <p>
              This browser is still signed in as <strong className="[overflow-wrap:anywhere] text-ink">{other.signedInAs}</strong>.
            </p>
          </StatusPanel>
          <ErrorNote>{error}</ErrorNote>
          <Button size="lg" full loading={switching} onClick={switchAccount}>
            Switch account
          </Button>
          <Button variant="secondary" full disabled={switching} onClick={() => setStay(true)} className="h-auto min-h-11 py-2">
            <span className="min-w-0 [overflow-wrap:anywhere]">Stay signed in as {other.signedInAs}</span>
          </Button>
        </Card>
      </AuthFrame>
    );
  }

  const emailErr = touched ? emailError(email) : null;
  const passwordErr = touched && !password ? "Enter your password." : null;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setError(null);
    if (emailError(email) || !password) return;
    setBusy(true);
    setResend("idle");
    try {
      await signIn(email, password);
      // The redirect effect takes over once the session and profile arrive.
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  const sendAgain = async () => {
    setResend("sending");
    try {
      await resendConfirmation(email, inviteToken);
      setResend("sent");
      setError(null);
    } catch (err) {
      setError(errMsg(err));
      setResend("idle");
    }
  };

  const signupHref = inviteToken
    ? `/signup?invite=${inviteToken}`
    : next
      ? `/signup?next=${encodeURIComponent(next)}`
      : "/signup";

  return (
    <AuthFrame title="Log in" subtitle={inviteToken ? "Log in to accept your crew invite." : "Welcome back to ClearSweep."}>
      <Card className="p-5">
        <form onSubmit={submit} noValidate className="space-y-4">
          {confirmed && !linkError && !error && (
            <p role="status" className="flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2.5 text-sm font-medium text-emerald-900">
              <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              <span>Email confirmed. Log in to continue.</span>
            </p>
          )}
          {linkError && !error && <ErrorNote>{linkError}</ErrorNote>}
          <TextField
            label="Email"
            name="email"
            type="email"
            inputMode="email"
            autoComplete="email"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="next"
            placeholder="you@example.com"
            value={email}
            onChange={setEmail}
            error={emailErr}
            locked={lockEmail}
            hint={lockEmail ? "Your invite was sent to this address." : undefined}
            disabled={busy}
          />
          <PasswordField name="password" value={password} onChange={setPassword} error={passwordErr} enterKeyHint="go" disabled={busy} />
          <ErrorNote>{error}</ErrorNote>
          {resend === "sent" && (
            <p role="status" className="rounded-xl bg-emerald-50 px-3 py-2 text-sm font-medium text-emerald-900">
              Confirmation email sent. Check your inbox and spam folder.
            </p>
          )}
          {error && NOT_CONFIRMED.test(error) && resend !== "sent" && (
            <Button type="button" variant="secondary" full loading={resend === "sending"} onClick={sendAgain}>
              Resend confirmation email
            </Button>
          )}
          <Button type="submit" size="lg" full loading={busy}>
            Log in
          </Button>
          <div className="-mb-2 flex justify-center">
            <TextLink href="/forgot-password" className="text-sm">
              Forgot your password?
            </TextLink>
          </div>
        </form>
      </Card>
      <p className="mt-4 flex flex-wrap items-center justify-center gap-x-1.5 text-center text-sm text-ink-2">
        New to ClearSweep? <TextLink href={signupHref}>Create an account</TextLink>
      </p>
    </AuthFrame>
  );
}

export default function LoginPage() {
  return (
    <Suspense fallback={<PageLoader />}>
      <LoginForm />
    </Suspense>
  );
}
