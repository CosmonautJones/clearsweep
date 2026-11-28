"use client";

import { useEffect, useState } from "react";
import { CheckCircle2, LinkIcon } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { AuthFrame, ButtonLink, PasswordField, StatusPanel } from "@/components/auth/AuthUI";
import { Button, Card, ErrorNote, PageLoader } from "@/components/ui";
import { authLinkError, homeFor, passwordError } from "@/lib/authLogic";
import { errMsg } from "@/lib/format";

export default function ResetPasswordPage() {
  const { session, profile, loading, recovering, updatePassword } = useAuth();
  const [password, setPassword] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [linkError, setLinkError] = useState<string | null>(null);

  useEffect(() => setLinkError(authLinkError(window.location.search, window.location.hash)), []);

  if (loading) return <PageLoader />;

  if (done) {
    return (
      <AuthFrame title="Password updated" subtitle="You're all set.">
        <Card className="space-y-4 p-5">
          <StatusPanel icon={<CheckCircle2 className="h-7 w-7" />} title="Your new password is saved">
            <p>Use it the next time you log in to ClearSweep.</p>
          </StatusPanel>
          <ButtonLink href={session ? homeFor(profile?.role) : "/login"} size="md">
            {session ? "Continue" : "Log in"}
          </ButtonLink>
        </Card>
      </AuthFrame>
    );
  }

  // The emailed link signs the visitor in before this screen renders. No session = dead link.
  if (!session) {
    return (
      <AuthFrame title="Reset link expired" subtitle="Let's get you a fresh one.">
        <Card className="space-y-4 p-5">
          <StatusPanel icon={<LinkIcon className="h-7 w-7" />} title="This link can't be used" tone="muted">
            <p>{linkError ?? "Reset links work once and expire after an hour."}</p>
            <p>Open the link on the same phone or computer you requested it from.</p>
          </StatusPanel>
          <ButtonLink href="/forgot-password" size="md">
            Send a new link
          </ButtonLink>
          <ButtonLink href="/login" size="md" variant="secondary">
            Back to log in
          </ButtonLink>
        </Card>
      </AuthFrame>
    );
  }

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setError(null);
    if (passwordError(password)) return;
    setBusy(true);
    try {
      await updatePassword(password);
      setDone(true);
    } catch (err) {
      setError(errMsg(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthFrame
      title="Choose a new password"
      subtitle={recovering ? "Almost there — pick something you'll remember." : `Signed in as ${session.user.email ?? "your account"}.`}
    >
      <Card className="p-5">
        <form onSubmit={submit} noValidate className="space-y-4">
          {/* Lets password managers attach the new password to the right account. */}
          <input type="email" name="email" autoComplete="username" value={session.user.email ?? ""} readOnly hidden />
          <PasswordField
            fresh
            label="New password"
            name="new-password"
            value={password}
            onChange={setPassword}
            error={touched || password ? passwordError(password) : null}
            enterKeyHint="go"
            disabled={busy}
            autoFocus
          />
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" size="lg" full loading={busy}>
            Save new password
          </Button>
          {!recovering && (
            <ButtonLink href={homeFor(profile?.role)} size="md" variant="secondary">
              Cancel
            </ButtonLink>
          )}
        </form>
      </Card>
    </AuthFrame>
  );
}
