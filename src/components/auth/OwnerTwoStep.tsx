"use client";

import { useCallback, useEffect, useState } from "react";
import { ShieldCheck, ShieldOff, Smartphone } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, Card, ErrorNote, PageLoader } from "@/components/ui";
import { TextField } from "@/components/auth/AuthUI";
import { supabase } from "@/lib/supabase";
import { cleanCode, codeReady, groupSecret, mfaErrorMessage, needsSecondStep } from "@/lib/mfa";

type GateState = "checking" | "ok" | "code";

/**
 * Wraps the owner screens on the live site. When the owner has turned on two-step sign-in and this
 * session has only had the password, it asks for the 6-digit code first. The database refuses owner
 * data until then anyway (public.is_owner), so this screen is what keeps the owner from seeing errors.
 */
export function OwnerTwoStepGate({ children }: { children: React.ReactNode }) {
  const [state, setState] = useState<GateState>("checking");

  const check = useCallback(async () => {
    const { data, error } = await supabase().auth.mfa.getAuthenticatorAssuranceLevel();
    // If the check itself fails, let the database decide: it still refuses owner data without the code.
    setState(!error && needsSecondStep(data) ? "code" : "ok");
  }, []);

  useEffect(() => {
    void check();
  }, [check]);

  if (state === "checking") return <PageLoader />;
  if (state === "code") return <CodePrompt onDone={() => setState("ok")} />;
  return <>{children}</>;
}

function CodePrompt({ onDone }: { onDone: () => void }) {
  const { signOut } = useAuth();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!codeReady(code) || busy) return;
    setBusy(true);
    setError(null);
    const mfa = supabase().auth.mfa;
    const { data: factors, error: listError } = await mfa.listFactors();
    const factor = factors?.totp.find((f) => f.status === "verified");
    if (listError || !factor) {
      setBusy(false);
      return setError(mfaErrorMessage(listError?.message ?? "No authenticator app is set up on this account."));
    }
    const { error: verifyError } = await mfa.challengeAndVerify({ factorId: factor.id, code: cleanCode(code) });
    setBusy(false);
    if (verifyError) return setError(mfaErrorMessage(verifyError.message));
    onDone();
  };

  return (
    <div className="mx-auto max-w-sm pt-6">
      <Card className="p-5">
        <div className="mb-3 flex items-center gap-2">
          <ShieldCheck className="h-6 w-6 text-brand" aria-hidden />
          <h1 className="text-xl font-extrabold">Enter your code</h1>
        </div>
        <p className="mb-4 text-sm text-ink-2">
          Open your authenticator app and enter the 6-digit code for ScrubSite.
        </p>
        <form onSubmit={submit} className="space-y-3">
          <TextField
            label="6-digit code"
            value={code}
            onChange={(v) => setCode(v.replace(/[^\d\s]/g, "").slice(0, 7))}
            inputMode="numeric"
            autoComplete="one-time-code"
            autoFocus
            enterKeyHint="go"
          />
          <ErrorNote>{error}</ErrorNote>
          <Button type="submit" size="lg" full loading={busy} disabled={!codeReady(code)}>
            Continue
          </Button>
        </form>
        <button type="button" onClick={() => void signOut()} className="mt-3 w-full text-center text-sm font-semibold text-ink-3 hover:text-ink">
          Sign out
        </button>
      </Card>
      <p className="mt-3 px-2 text-center text-xs text-ink-3">
        Lost your phone? Whoever runs your Supabase project can remove the app from your account under
        Authentication, Users.
      </p>
    </div>
  );
}

type Factor = { id: string; status: string; friendly_name?: string | null };
type Enrolling = { factorId: string; qr: string; secret: string };

/** Owner account menu: turn two-step sign-in on or off. */
export function OwnerTwoStepSettings() {
  const [factor, setFactor] = useState<Factor | null | undefined>(undefined);
  const [enrolling, setEnrolling] = useState<Enrolling | null>(null);
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmOff, setConfirmOff] = useState(false);

  const load = useCallback(async () => {
    const { data, error: e } = await supabase().auth.mfa.listFactors();
    if (e) return setError(mfaErrorMessage(e.message));
    setFactor((data?.totp.find((f) => f.status === "verified") as Factor | undefined) ?? null);
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const start = async () => {
    setBusy(true);
    setError(null);
    const mfa = supabase().auth.mfa;
    // Clear any half-finished setup first: Supabase keeps unverified factors around.
    const { data: list } = await mfa.listFactors();
    for (const f of list?.all ?? []) if (f.status !== "verified") await mfa.unenroll({ factorId: f.id });
    const { data, error: e } = await mfa.enroll({ factorType: "totp", friendlyName: "ScrubSite owner" });
    setBusy(false);
    if (e || !data || data.type !== "totp") return setError(mfaErrorMessage(e?.message));
    setEnrolling({ factorId: data.id, qr: data.totp.qr_code, secret: data.totp.secret });
  };

  const finish = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!enrolling || !codeReady(code) || busy) return;
    setBusy(true);
    setError(null);
    const { error: verifyError } = await supabase().auth.mfa.challengeAndVerify({ factorId: enrolling.factorId, code: cleanCode(code) });
    setBusy(false);
    if (verifyError) return setError(mfaErrorMessage(verifyError.message));
    setEnrolling(null);
    setCode("");
    await load();
  };

  const turnOff = async () => {
    if (!factor) return;
    setBusy(true);
    setError(null);
    const { error: e } = await supabase().auth.mfa.unenroll({ factorId: factor.id });
    setBusy(false);
    setConfirmOff(false);
    if (e) return setError(mfaErrorMessage(e.message));
    await load();
  };

  return (
    <section aria-labelledby="two-step-title" className="space-y-2 rounded-2xl border border-line p-3.5">
      <div className="flex items-center gap-2">
        {factor ? <ShieldCheck className="h-5 w-5 text-emerald-600" aria-hidden /> : <ShieldOff className="h-5 w-5 text-ink-3" aria-hidden />}
        <h3 id="two-step-title" className="font-extrabold">Two-step sign-in</h3>
        <span className={factor ? "ml-auto text-xs font-bold text-emerald-700" : "ml-auto text-xs font-bold text-ink-3"}>
          {factor === undefined ? "" : factor ? "On" : "Off"}
        </span>
      </div>
      <p className="text-xs text-ink-2">
        Your account sees every client&apos;s address and door code. With this on, signing in also needs a code from an
        authenticator app on your phone.
      </p>

      {factor === null && !enrolling && (
        <Button variant="secondary" full loading={busy} onClick={start}>
          <Smartphone className="h-4 w-4" /> Turn on
        </Button>
      )}

      {enrolling && (
        <form onSubmit={finish} className="space-y-2.5">
          <p className="text-sm text-ink-2">
            1. In an authenticator app (Google Authenticator, 1Password, Authy), scan this code.
          </p>
          {/* Supabase returns the QR as an SVG data URL. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={enrolling.qr} alt="QR code for your authenticator app" className="mx-auto h-44 w-44 rounded-xl bg-white p-2" />
          <p className="text-xs text-ink-3">
            Can&apos;t scan? Type this key into the app instead:{" "}
            <code className="select-all break-all font-mono text-ink">{groupSecret(enrolling.secret)}</code>
          </p>
          <TextField
            label="2. Enter the 6-digit code it shows"
            value={code}
            onChange={(v) => setCode(v.replace(/[^\d\s]/g, "").slice(0, 7))}
            inputMode="numeric"
            autoComplete="one-time-code"
          />
          <Button type="submit" full loading={busy} disabled={!codeReady(code)}>
            Turn on two-step sign-in
          </Button>
          <Button type="button" variant="secondary" full onClick={() => { setEnrolling(null); setCode(""); }}>
            Cancel
          </Button>
        </form>
      )}

      {factor && !confirmOff && (
        <Button variant="secondary" full onClick={() => setConfirmOff(true)}>
          Turn off
        </Button>
      )}
      {factor && confirmOff && (
        <div className="space-y-2 rounded-xl bg-surface-2 p-3">
          <p className="text-sm font-semibold">Turn off two-step sign-in? Your password alone will open the owner account.</p>
          <Button variant="danger" full loading={busy} onClick={turnOff}>
            Yes, turn it off
          </Button>
          <Button variant="secondary" full onClick={() => setConfirmOff(false)}>
            Keep it on
          </Button>
        </div>
      )}
      <ErrorNote>{error}</ErrorNote>
    </section>
  );
}
