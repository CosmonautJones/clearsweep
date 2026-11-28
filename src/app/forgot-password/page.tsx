"use client";

import { useState } from "react";
import { MailCheck } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { AuthFrame, ButtonLink, StatusPanel, TextField, TextLink } from "@/components/auth/AuthUI";
import { useAuthRedirect } from "@/components/auth/useAuthRedirect";
import { Button, Card, ErrorNote, PageLoader } from "@/components/ui";
import { OFFLINE_MESSAGE, emailError, normalizeEmail } from "@/lib/authLogic";
import { errMsg } from "@/lib/format";

export default function ForgotPasswordPage() {
  const { sendPasswordReset } = useAuth();
  const redirecting = useAuthRedirect();
  const [email, setEmail] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [sentTo, setSentTo] = useState<string | null>(null);

  if (redirecting) return <PageLoader />;

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setError(null);
    if (emailError(email)) return;
    setBusy(true);
    try {
      await sendPasswordReset(email);
    } catch (err) {
      // Only a connection failure is reported. Every other outcome (unknown email, per-account
      // cooldown, …) looks identical, so this screen never reveals whether an account exists.
      if (errMsg(err) === OFFLINE_MESSAGE) {
        setError(OFFLINE_MESSAGE);
        setBusy(false);
        return;
      }
    }
    setSentTo(normalizeEmail(email));
    setBusy(false);
  };

  if (sentTo) {
    return (
      <AuthFrame title="Check your email" subtitle="Your reset link is on its way.">
        <Card className="space-y-4 p-5">
          <StatusPanel icon={<MailCheck className="h-7 w-7" />} title="Reset link sent">
            <p>
              If an account exists for <strong className="[overflow-wrap:anywhere] text-ink">{sentTo}</strong>, we&apos;ve emailed a link to choose a
              new password.
            </p>
            <p>It can take a minute, and may land in spam. The link works once and expires after an hour.</p>
          </StatusPanel>
          <ButtonLink href="/login" size="md">
            Back to log in
          </ButtonLink>
          <div className="-my-2 flex justify-center">
            <button
              type="button"
              className="inline-flex min-h-10 items-center text-sm font-bold text-ink-2 hover:text-ink"
              onClick={() => {
                setSentTo(null);
                setTouched(false);
              }}
            >
              Try a different email
            </button>
          </div>
        </Card>
      </AuthFrame>
    );
  }

  return (
    <AuthFrame title="Reset your password" subtitle="Enter your email and we'll send you a reset link.">
      <Card className="p-5">
        <form onSubmit={submit} noValidate className="space-y-4">
          <TextField
            label="Email"
            name="email"
            type="email"
            inputMode="email"
            autoComplete="email"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="send"
            placeholder="you@example.com"
            value={email}
            onChange={setEmail}
            error={touched ? emailError(email) : null}
            disabled={busy}
          />
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" size="lg" full loading={busy}>
            Send reset link
          </Button>
        </form>
      </Card>
      <p className="mt-4 flex justify-center text-sm">
        <TextLink href="/login">Back to log in</TextLink>
      </p>
    </AuthFrame>
  );
}
