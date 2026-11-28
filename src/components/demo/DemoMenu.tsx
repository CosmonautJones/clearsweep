"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import clsx from "clsx";
import { Check, Database, Loader2, LogOut, MoreVertical, Palette, Smartphone, Users } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { ROLE_INFO, supabase } from "@/lib/supabase";
import { ROLE_ICON, ROLES, useRoleSwitch } from "./useRoleSwitch";
import { clearDemoDrafts } from "@/components/customer/booking/draft";
import { APP_VERSION } from "@/lib/version";
import { errMsg } from "@/lib/format";
import { useTheme } from "@/lib/themes";

/** Header button that opens the demo/settings sheet: switch demo account, theme, reset seed data, sign out, how-to. */
export function DemoMenu() {
  const { profile, signOut } = useAuth();
  const { theme, setTheme, themes } = useTheme();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [resetting, setResetting] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { switching, switchTo, current } = useRoleSwitch();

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
      clearDemoDrafts();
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
          <div className="rounded-2xl border border-line p-2">
            <p className="flex items-center gap-2 px-2 pb-1 pt-1.5 font-bold">
              <Users className="h-5 w-5 text-brand" /> Demo accounts
            </p>
            {ROLES.map((r) => {
              const Icon = ROLE_ICON[r];
              const on = current === r;
              return (
                <button
                  key={r}
                  disabled={!!switching}
                  aria-pressed={on}
                  onClick={async () => {
                    if (on) return;
                    close();
                    await switchTo(r);
                  }}
                  className={clsx(
                    "flex w-full items-center gap-3 rounded-xl px-2 py-2.5 text-left hover:bg-surface-2 disabled:opacity-60",
                    on && "bg-brand-soft/60",
                  )}
                >
                  <span
                    className={clsx(
                      "flex h-10 w-10 shrink-0 items-center justify-center rounded-full",
                      on ? "bg-brand text-white" : "bg-surface-2 text-ink-2",
                    )}
                  >
                    {switching === r ? <Loader2 className="h-5 w-5 animate-spin" /> : <Icon className="h-5 w-5" />}
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block font-bold">{ROLE_INFO[r].label}</span>
                    <span className="block truncate text-xs text-ink-3">
                      {on && profile ? `Signed in · ${profile.full_name}` : ROLE_INFO[r].who}
                    </span>
                  </span>
                  {on ? <Check className="h-5 w-5 text-brand" /> : <span className="text-xs font-semibold text-ink-3">Switch</span>}
                </button>
              );
            })}
          </div>

          <div className="rounded-2xl border border-line p-4">
            <div className="flex items-start gap-3">
              <Database className="mt-0.5 h-5 w-5 shrink-0 text-brand" />
              <div className="flex-1">
                <p className="font-bold">Reset / Load Demo Data</p>
                <p className="mt-0.5 text-sm text-ink-3">
                  Restores Sam (first clean), Alex (Plus member with a saved baseline), the BrightClean Ypsilanti hub, 3 open
                  new-client baselines and 1 maintenance clean in progress. Wipes job, chat and payment changes for
                  every demo account.
                </p>
                <p className="mt-1 text-xs font-semibold text-ink-2">Owner rate-card edits are kept (not reset).</p>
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
              <li>Open it as the Crew on a second device — and the Owner on a third if you like.</li>
              <li>Book, accept, chat, upload photos or sign off the walk-through — every screen updates live.</li>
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
