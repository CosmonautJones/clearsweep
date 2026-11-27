"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Check, Database, LogOut, MoreVertical, Palette, Smartphone, UserRound } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, ErrorNote, Pill } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { supabase } from "@/lib/supabase";
import { APP_VERSION } from "@/lib/version";
import { errMsg } from "@/lib/format";
import { useTheme } from "@/lib/themes";

/** Header button that opens the demo/settings sheet: reset seed data, account, sign out, how-to. */
export function DemoMenu() {
  const { profile, signOut } = useAuth();
  const { theme, setTheme, themes } = useTheme();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const close = () => {
    setOpen(false);
    setConfirming(false);
    setError(null);
  };

  const reset = async () => {
    setResetting(true);
    setError(null);
    try {
      const { error: e } = await supabase().rpc("reset_demo");
      if (e) throw e;
      window.location.reload();
    } catch (e) {
      setError(errMsg(e));
      setResetting(false);
    }
  };

  const doSignOut = async () => {
    setSigningOut(true);
    try {
      await signOut();
      close();
      router.replace("/");
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSigningOut(false);
    }
  };

  return (
    <>
      <button
        onClick={() => setOpen(true)}
        className="flex h-9 w-9 items-center justify-center rounded-full text-ink-2 hover:bg-surface-2"
        aria-label="Demo menu"
        title="Demo menu"
      >
        <MoreVertical className="h-5 w-5" />
      </button>

      <Sheet open={open} onClose={close} title="Demo settings">
        <div className="space-y-4">
          {profile && (
            <div className="flex items-center gap-3 rounded-2xl bg-surface-2 p-3">
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand text-white">
                <UserRound className="h-5 w-5" />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate font-bold">{profile.full_name}</p>
                <p className="text-xs text-ink-3">Signed in as</p>
              </div>
              <Pill className={profile.role === "crew" ? "bg-ink! text-white!" : "bg-brand-soft! text-brand-dark!"}>
                {profile.role === "crew" ? "Crew" : "Customer"}
              </Pill>
            </div>
          )}

          <div className="rounded-2xl border border-line p-4">
            <div className="flex items-start gap-3">
              <Database className="mt-0.5 h-5 w-5 shrink-0 text-brand" />
              <div className="flex-1">
                <p className="font-bold">Reset / Load Demo Data</p>
                <p className="mt-0.5 text-sm text-ink-3">
                  Restores the sample customer (with a saved Deep Clean baseline), 2 open local jobs and 1 job in
                  progress. Wipes all demo changes for both accounts.
                </p>
              </div>
            </div>
            <div className="mt-3">
              {confirming ? (
                <div className="flex gap-2">
                  <Button variant="secondary" full onClick={() => setConfirming(false)} disabled={resetting}>
                    Cancel
                  </Button>
                  <Button variant="danger" full loading={resetting} onClick={reset}>
                    Yes, reset
                  </Button>
                </div>
              ) : (
                <Button variant="dark" full onClick={() => setConfirming(true)}>
                  Reset demo data
                </Button>
              )}
            </div>
          </div>

          <div className="rounded-2xl border border-line p-4">
            <div className="flex items-center gap-2 font-bold">
              <Palette className="h-5 w-5 text-brand" /> Theme
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {themes.map((t) => (
                <button
                  key={t.id}
                  onClick={() => setTheme(t.id)}
                  className={`flex items-center gap-2 rounded-full border px-3 py-1.5 text-sm font-semibold ${
                    theme === t.id ? "border-ink bg-surface-2" : "border-line"
                  }`}
                  aria-pressed={theme === t.id}
                >
                  <span className="h-4 w-4 rounded-full" style={{ background: t.brand }} />
                  {t.label}
                  {theme === t.id && <Check className="h-3.5 w-3.5" />}
                </button>
              ))}
            </div>
            <p className="mt-2 text-xs text-ink-3">Saved on this device. Share a link with ?theme=ocean to preset it.</p>
          </div>

          <div className="rounded-2xl bg-brand-soft/60 p-4">
            <div className="flex items-center gap-2 font-bold text-brand-dark">
              <Smartphone className="h-5 w-5" /> How to demo
            </div>
            <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm text-ink-2">
              <li>Open ClearSweep as the Customer on one device (or browser window).</li>
              <li>Open it as the Crew on a second device.</li>
              <li>Book, accept, chat, request a scope change or upload photos — the other screen updates live.</li>
            </ol>
          </div>

          <ErrorNote>{error}</ErrorNote>

          <Button variant="secondary" full loading={signingOut} onClick={doSignOut}>
            <LogOut className="h-4 w-4" /> Sign out
          </Button>

          <p className="pb-1 text-center text-xs text-ink-3">ClearSweep v{APP_VERSION} · Demo mode, no real payments</p>
        </div>
      </Sheet>
    </>
  );
}
