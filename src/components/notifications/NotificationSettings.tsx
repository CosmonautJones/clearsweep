"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { BellRing, Loader2, MessageSquareText, Share } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { Button, ErrorNote } from "@/components/ui";
import { supabase } from "@/lib/supabase";
import { IS_DEMO } from "@/lib/mode";
import { pushStateFor, type PushState } from "@/lib/notify/inbox";
import { rpcErrorMessage } from "@/lib/authLogic";
import { formatUsPhone } from "@/lib/format";
import { currentSubscription, disablePush, enablePush, PUSH_CONFIGURED, pushPermission, pushSupport, syncSubscription } from "./pushClient";
import { useNotificationsAvailability } from "./store";

/** One full-width row that is the switch: label + hint on the left, track on the right. */
function SwitchRow({
  label,
  hint,
  checked,
  busy,
  disabled,
  onChange,
}: {
  label: string;
  hint?: React.ReactNode;
  checked: boolean;
  busy?: boolean;
  disabled?: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled || busy}
      onClick={() => onChange(!checked)}
      className="flex min-h-12 w-full items-center gap-3 rounded-xl py-1.5 text-left disabled:opacity-60"
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold text-ink">{label}</span>
        {hint && <span className="block text-xs leading-snug text-ink-3">{hint}</span>}
      </span>
      <span
        aria-hidden
        className={clsx(
          "relative flex h-7 w-12 shrink-0 items-center rounded-full transition-colors",
          checked ? "bg-brand" : "bg-line",
        )}
      >
        <span
          className={clsx(
            "absolute left-0.5 flex h-6 w-6 items-center justify-center rounded-full bg-white shadow transition-transform",
            checked && "translate-x-5",
          )}
        >
          {busy && <Loader2 className="h-3.5 w-3.5 animate-spin text-ink-3" />}
        </span>
      </span>
    </button>
  );
}

/**
 * "Notifications on this device": subscribes this browser to web push. Permission is only ever
 * requested from the tap on the switch. Renders nothing when no VAPID key is configured.
 */
export function PushToggle({ onEnabled }: { onEnabled?: () => void }) {
  const { profile } = useAuth();
  const uid = profile?.id;
  const [state, setState] = useState<PushState | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const support = pushSupport();
    const subscribed = support === "ok" ? !!(await currentSubscription()) : false;
    setState(pushStateFor(support, pushPermission(), subscribed));
  }, []);

  useEffect(() => {
    if (!PUSH_CONFIGURED) return;
    void refresh();
  }, [refresh]);
  useEffect(() => {
    if (PUSH_CONFIGURED && uid && state === "on") void syncSubscription(uid);
  }, [uid, state]);

  if (!PUSH_CONFIGURED || !uid || state === null) return null;

  const toggle = async (next: boolean) => {
    setBusy(true);
    setError(null);
    setNote(null);
    try {
      if (next) {
        const permission = await enablePush(uid);
        if (permission === "granted") onEnabled?.();
        else if (permission === "default") setNote("No problem — tap the switch again whenever you'd like alerts.");
      } else {
        await disablePush();
      }
    } catch (e) {
      setError(rpcErrorMessage(e, "We couldn't change notifications on this device. Please try again."));
    } finally {
      await refresh();
      setBusy(false);
    }
  };

  if (state === "unsupported")
    return (
      <p data-push-state="unsupported" className="py-1.5 text-sm text-ink-3">
        This browser can&apos;t show alerts. Your updates are still under the bell at the top.
      </p>
    );
  if (state === "needs-install")
    return (
      <div data-push-state="needs-install" className="rounded-xl bg-surface-2 p-3 text-sm text-ink-2">
        <p className="font-semibold text-ink">Get alerts on this iPhone or iPad</p>
        <ol className="mt-1 list-decimal space-y-0.5 pl-5">
          <li>
            Tap <Share aria-label="Share" className="inline h-4 w-4 align-[-2px]" /> in Safari, then <b>Add to Home Screen</b>.
          </li>
          <li>Open ClearSweep from your Home Screen.</li>
          <li>Come back to this menu and turn alerts on.</li>
        </ol>
      </div>
    );
  if (state === "denied")
    return (
      <div data-push-state="denied" className="rounded-xl bg-amber-50 p-3 text-sm text-amber-900">
        <p className="font-semibold">Alerts are blocked for ClearSweep on this device</p>
        <p className="mt-1">
          To turn them back on, tap the lock or settings icon next to the address bar and set Notifications to Allow. If you
          added ClearSweep to your Home Screen, open your phone&apos;s Settings → Notifications → ClearSweep instead. Then
          reopen this menu.
        </p>
      </div>
    );

  return (
    <div data-push-state={state}>
      <SwitchRow
        label="Alerts on this device"
        hint={state === "on" ? "On. We'll let you know the moment something changes." : "Get an alert when your clean changes."}
        checked={state === "on"}
        busy={busy}
        onChange={toggle}
      />
      {note && <p className="pb-1 text-xs text-ink-3">{note}</p>}
      <ErrorNote>{error}</ErrorNote>
    </div>
  );
}
/**
 * Notifications card for the account menu (live) and the demo menu: this device's push switch plus
 * the account-wide `notify_push` / `notify_email` preferences. Hidden until the notifications
 * schema is known to exist.
 */
export function NotificationSettings() {
  const { profile, refreshProfile } = useAuth();
  const availability = useNotificationsAvailability();
  const [saving, setSaving] = useState<"notify_email" | "notify_push" | null>(null);
  const [override, setOverride] = useState<{ notify_email?: boolean; notify_push?: boolean }>({});
  const [error, setError] = useState<string | null>(null);

  const stored = { notify_email: profile?.notify_email !== false, notify_push: profile?.notify_push !== false };
  // Drop the optimistic value once the profile has caught up.
  useEffect(() => setOverride({}), [profile?.notify_email, profile?.notify_push]);

  if (!profile || availability !== "yes") return null;

  const set = async (column: "notify_email" | "notify_push", value: boolean) => {
    setSaving(column);
    setError(null);
    setOverride((o) => ({ ...o, [column]: value }));
    try {
      const { error: e } = await supabase().from("profiles").update({ [column]: value }).eq("id", profile.id);
      if (e) throw e;
      await refreshProfile();
    } catch (e) {
      setOverride((o) => ({ ...o, [column]: undefined }));
      setError(rpcErrorMessage(e, "We couldn't save that setting. Please try again."));
    } finally {
      setSaving(null);
    }
  };
  const value = (column: "notify_email" | "notify_push") => override[column] ?? stored[column];

  return (
    <div className="rounded-2xl border border-line p-4" data-testid="notification-settings">
      <div className="flex items-center gap-2 font-bold">
        <BellRing className="h-5 w-5 text-brand" /> Notifications
      </div>
      <div className="mt-2 divide-y divide-line/70">
        {PUSH_CONFIGURED && (
          <div className="py-1.5">
            <PushToggle onEnabled={() => (value("notify_push") ? undefined : void set("notify_push", true))} />
          </div>
        )}
        {PUSH_CONFIGURED && (
          <div className="py-1.5">
            <SwitchRow
              label="Push alerts"
              hint="For every device you've turned alerts on."
              checked={value("notify_push")}
              busy={saving === "notify_push"}
              disabled={saving !== null}
              onChange={(v) => void set("notify_push", v)}
            />
          </div>
        )}
        <div className="py-1.5">
          <SwitchRow
            label="Email updates"
            hint={IS_DEMO ? "Demo accounts never get real email." : "Booking changes, reviews and reminders."}
            checked={value("notify_email")}
            busy={saving === "notify_email"}
            disabled={saving !== null}
            onChange={(v) => void set("notify_email", v)}
          />
        </div>
      </div>
      <ErrorNote>{error}</ErrorNote>
      <TextAlerts />
    </div>
  );
}

/**
 * Text alerts are shown only once the business has a texting account (`NEXT_PUBLIC_SMS_ENABLED`)
 * and the database has the 0.8 columns, so nobody turns on texts that would never come.
 */
export const SMS_ENABLED = process.env.NEXT_PUBLIC_SMS_ENABLED === "true";


/**
 * 0.8: opt in to texts for visit reminders and "on my way". Turning it on records consent with the
 * time (`set_sms_alerts`); replying STOP to any text turns it off on Twilio's side and here.
 */
function TextAlerts() {
  const { profile, refreshProfile } = useAuth();
  const [phone, setPhone] = useState(() => formatUsPhone(profile?.sms_phone ?? profile?.phone));
  const [editing, setEditing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!SMS_ENABLED || IS_DEMO || !profile || !("sms_consent_at" in profile)) return null;

  const on = !!profile.sms_consent_at && !profile.sms_opted_out_at;
  const stopped = !!profile.sms_opted_out_at;

  async function save(next: boolean) {
    setSaving(true);
    setError(null);
    const { error: e } = await supabase().rpc("set_sms_alerts", { p_phone: next ? phone : null, p_on: next });
    if (e) {
      setSaving(false);
      return setError(rpcErrorMessage(e, "We couldn't save that. Please try again."));
    }
    await refreshProfile();
    setSaving(false);
    setEditing(false);
  }

  return (
    <div className="mt-3 border-t border-line/70 pt-3" data-testid="text-alerts">
      <p className="flex items-center gap-2 text-[15px] font-semibold">
        <MessageSquareText className="h-4 w-4 text-brand" aria-hidden /> Text alerts
      </p>
      <p className="text-xs leading-snug text-ink-3">The day-before reminder for a clean, and a text when your cleaner is on the way. Nothing else.</p>
      {on && !editing ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="text-sm font-semibold">On for {formatUsPhone(profile.sms_phone)}</span>
          <Button size="sm" variant="secondary" disabled={saving} onClick={() => { setPhone(formatUsPhone(profile.sms_phone)); setEditing(true); }}>
            Change number
          </Button>
          <Button size="sm" variant="secondary" loading={saving} onClick={() => void save(false)}>
            Turn off
          </Button>
        </div>
      ) : (
        <div className="mt-2 space-y-2">
          {stopped && !editing && <p className="text-xs font-semibold text-amber-800">You replied STOP, so texts are off. To get them again, reply START to one of our texts, then turn them on here.</p>}
          <label className="block">
            <span className="text-xs font-semibold text-ink-2">US mobile number</span>
            <input
              type="tel"
              inputMode="tel"
              autoComplete="tel-national"
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              placeholder="(734) 555-0123"
              className="mt-1 w-full rounded-xl border border-line bg-surface-2 p-3 text-sm"
            />
          </label>
          <p className="text-[11px] leading-snug text-ink-3">
            By turning on texts you agree to get these automated texts from BrightClean at this number. Up to 2 per clean. Consent isn&apos;t a
            condition of booking. Msg &amp; data rates may apply. Reply STOP to opt out, HELP for help.
          </p>
          <div className="flex gap-2">
            <Button size="sm" disabled={phone.replace(/\D/g, "").length < 10} loading={saving} onClick={() => void save(true)}>
              Turn on texts
            </Button>
            {editing && (
              <Button size="sm" variant="secondary" disabled={saving} onClick={() => setEditing(false)}>
                Keep {formatUsPhone(profile.sms_phone)}
              </Button>
            )}
          </div>
        </div>
      )}
      <ErrorNote>{error}</ErrorNote>
    </div>
  );
}
