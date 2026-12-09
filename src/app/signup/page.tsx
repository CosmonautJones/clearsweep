"use client";

import { Suspense, useEffect, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { Info, MailCheck } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { AuthFrame, PasswordField, StatusPanel, TextField, TextLink } from "@/components/auth/AuthUI";
import { rememberSignup } from "@/components/auth/pendingSignup";
import { useAuthRedirect } from "@/components/auth/useAuthRedirect";
import { useInviteInfo } from "@/components/auth/useInviteInfo";
import { Button, Card, ErrorNote, PageLoader } from "@/components/ui";
import { emailError, fitsEmailHint, invitePath, isUuid, nameError, normalizeEmail, normalizePhone, passwordError, phoneError } from "@/lib/authLogic";
import { errMsg } from "@/lib/format";

const RESEND_WAIT_S = 60;

function SignupForm() {
  const params = useSearchParams();
  const router = useRouter();
  const rawInvite = params.get("invite");
  const inviteToken = isUuid(rawInvite) ? rawInvite.toLowerCase() : null;
  const { lookup } = useInviteInfo(inviteToken);
  const invite = inviteToken && lookup.state === "done" && lookup.info.valid ? lookup.info : null;

  const { signUp, resendConfirmation } = useAuth();
  const redirecting = useAuthRedirect(inviteToken ? invitePath(inviteToken) : null);

  const [fullName, setFullName] = useState("");
  const [email, setEmail] = useState("");
  const [phone, setPhone] = useState("");
  const [password, setPassword] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [resend, setResend] = useState<"idle" | "sending" | "sent">("idle");
  const [wait, setWait] = useState(0);

  // 1.9.0: the invite lookup no longer hands out the invited address, only a hint of it
  // (p•••@example.com). The person types their own address; it has to fit the hint.
  useEffect(() => {
    if (!invite) return;
    if (invite.email) setEmail(invite.email);
  }, [invite]);

  // A dead or unreadable invite is explained on the invite page itself (with a retry).
  const inviteUnusable = !!inviteToken && (lookup.state === "error" || (lookup.state === "done" && !lookup.info.valid));
  useEffect(() => {
    if (inviteUnusable && inviteToken) router.replace(invitePath(inviteToken));
  }, [inviteUnusable, inviteToken, router]);

  useEffect(() => {
    if (wait <= 0) return;
    const t = setTimeout(() => setWait((w) => w - 1), 1000);
    return () => clearTimeout(t);
  }, [wait]);

  if (redirecting || inviteUnusable || (inviteToken && lookup.state === "loading")) return <PageLoader />;

  const loginHref = inviteToken
    ? `/login?next=${encodeURIComponent(invitePath(inviteToken))}`
    : "/login";

  if (sentTo) {
    const sendAgain = async () => {
      setResend("sending");
      setError(null);
      try {
        await resendConfirmation(sentTo, inviteToken);
        setResend("sent");
        setWait(RESEND_WAIT_S);
      } catch (err) {
        setError(errMsg(err));
        setResend("idle");
      }
    };
    return (
      <AuthFrame title="Check your email" subtitle="One more step to finish setting up your account.">
        <Card className="space-y-4 p-5">
          <StatusPanel icon={<MailCheck className="h-7 w-7" />} title="Confirm your email">
            <p>
              We sent a confirmation link to <strong className="[overflow-wrap:anywhere] text-ink">{sentTo}</strong>.
            </p>
            <p>Open it on this phone to finish{inviteToken ? " joining the crew" : ""}. It can take a minute, and may land in spam.</p>
            <p className="text-ink-3">Already have an account with this email? Log in instead.</p>
          </StatusPanel>
          <ErrorNote>{error}</ErrorNote>
          {resend === "sent" && (
            <p role="status" className="rounded-xl bg-emerald-50 px-3 py-2 text-center text-sm font-medium text-emerald-900">
              Sent again. Check your inbox.
            </p>
          )}
          <Button variant="secondary" full loading={resend === "sending"} disabled={wait > 0} onClick={sendAgain}>
            {wait > 0 ? `Resend in ${wait}s` : "Resend email"}
          </Button>
          <div className="-my-2 flex flex-wrap items-center justify-center gap-x-5 text-sm">
            <TextLink href={loginHref}>Log in</TextLink>
            {!invite && (
              <button
                type="button"
                className="inline-flex min-h-10 items-center font-bold text-ink-2 hover:text-ink"
                onClick={() => {
                  setSentTo(null);
                  setResend("idle");
                  setError(null);
                  setBusy(false);
                }}
              >
                Use a different email
              </button>
            )}
          </div>
        </Card>
      </AuthFrame>
    );
  }

  const errs = {
    name: nameError(fullName),
    email: emailError(email) ?? (invite && !fitsEmailHint(email, invite.email_hint) ? `Use the address your invite went to (${invite.email_hint}).` : null),
    phone: phoneError(phone, true),
    password: passwordError(password),
  };

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setError(null);
    if (errs.name || errs.email || errs.phone || errs.password) return;
    setBusy(true);
    try {
      const { needsConfirmation } = await signUp({
        email,
        password,
        fullName,
        phone: normalizePhone(phone) ?? "",
        inviteToken,
      });
      if (needsConfirmation) {
        rememberSignup(email);
        setSentTo(normalizeEmail(email));
        setWait(RESEND_WAIT_S);
        setPassword("");
      }
      // Otherwise the account is already signed in and the redirect effect takes over.
    } catch (err) {
      setError(errMsg(err));
      setBusy(false);
    }
  };

  return (
    <AuthFrame
      title={invite ? (invite.first_name ? `${invite.first_name}, join the crew` : "Join the crew") : "Create your account"}
      subtitle={invite ? "Set up your BrightClean crew account." : "Book a photo-verified clean in minutes."}
    >
      <Card className="p-5">
        <form onSubmit={submit} noValidate className="space-y-4">
          {!invite && (
            <p className="flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2.5 text-sm text-ink-2">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" aria-hidden />
              <span>
                This account is for <b className="text-ink">booking a clean</b>. Cleaners don&apos;t sign up here: you join from the invite link
                BrightClean sends you.
              </span>
            </p>
          )}
          <TextField
            label="Full name"
            name="name"
            autoComplete="name"
            autoCapitalize="words"
            enterKeyHint="next"
            placeholder="First and last name"
            value={fullName}
            onChange={setFullName}
            error={touched ? errs.name : null}
            disabled={busy}
          />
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
            error={touched ? errs.email : null}
            hint={invite?.email_hint ? `Use the address your invite went to: ${invite.email_hint}` : undefined}
            disabled={busy}
          />
          <TextField
            label="Mobile number"
            name="tel"
            type="tel"
            inputMode="tel"
            autoComplete="tel"
            enterKeyHint="next"
            placeholder="(734) 555-0123"
            value={phone}
            onChange={setPhone}
            error={touched ? errs.phone : null}
            hint={invite ? "So BrightClean and your customers can reach you." : "So your crew can reach you on clean day."}
            disabled={busy}
          />
          <PasswordField
            fresh
            name="new-password"
            value={password}
            onChange={setPassword}
            error={passwordErrorWhileTyping(password, touched)}
            enterKeyHint="go"
            disabled={busy}
          />
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" size="lg" full loading={busy}>
            {invite ? "Create crew account" : "Create account"}
          </Button>
          <p className="text-center text-xs leading-relaxed text-ink-3">
            By creating an account you agree to the <Link href="/terms" target="_blank" className="font-bold text-brand underline">Terms</Link> and{" "}
            <Link href="/privacy" target="_blank" className="font-bold text-brand underline">Privacy Policy</Link>.
          </p>
        </form>
      </Card>
      <p className="mt-4 flex flex-wrap items-center justify-center gap-x-1.5 text-center text-sm text-ink-2">
        Already have an account? <TextLink href={loginHref}>Log in</TextLink>
      </p>
    </AuthFrame>
  );
}

/** While typing, only nag about length once something is entered; after submit, show every error. */
function passwordErrorWhileTyping(password: string, touched: boolean): string | null {
  if (!touched && !password) return null;
  return passwordError(password);
}

export default function SignupPage() {
  return (
    <Suspense fallback={<PageLoader />}>
      <SignupForm />
    </Suspense>
  );
}
