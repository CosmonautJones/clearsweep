"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { Check, Copy, Mail, Phone, Send, Share2, UserPlus, Users } from "lucide-react";
import { Button, ErrorNote, PageLoader } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { TextField } from "@/components/auth/AuthUI";
import { Panel } from "@/components/owner/OwnerUI";
import { supabase } from "@/lib/supabase";
import { emailError, formatPhone, initialsOf, invitePath, normalizeEmail, rpcErrorMessage } from "@/lib/authLogic";
import { timeAgo } from "@/lib/format";
import type { CrewInvite, CrewInviteCreated, CrewList, CrewMember } from "@/lib/types";
import { num } from "@/lib/types";

const LOAD_FALLBACK = "We couldn't load your crew. Please try again.";

function parseList(data: unknown): CrewList {
  const d = (data ?? {}) as { members?: unknown; invites?: unknown };
  const members = (Array.isArray(d.members) ? d.members : []) as CrewMember[];
  const invites = (Array.isArray(d.invites) ? d.invites : []) as CrewInvite[];
  return {
    members: members
      .map((m) => ({ ...m, full_name: m.full_name || "Crew member", crew_active: m.crew_active !== false, online: !!m.online, jobs_completed: num(m.jobs_completed) }))
      .sort((a, b) => Number(b.crew_active) - Number(a.crew_active) || a.full_name.localeCompare(b.full_name)),
    invites,
  };
}

function daysLeft(iso: string) {
  const d = Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);
  return d <= 0 ? "Expires today" : d === 1 ? "Expires tomorrow" : `Expires in ${d} days`;
}

/** The one-time invite link with Copy / Share. The token is never shown again after this card closes. */
function InviteLinkCard({ invite, onDone }: { invite: CrewInviteCreated; onDone: () => void }) {
  const [url, setUrl] = useState("");
  const [copied, setCopied] = useState(false);
  const [canShare, setCanShare] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setUrl(`${window.location.origin}${invitePath(invite.token)}`);
    setCanShare(typeof navigator.share === "function");
    setCopied(false);
  }, [invite.token]);

  const copy = async () => {
    setError(null);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2500);
    } catch {
      setError("Couldn't copy automatically — press and hold the link to copy it.");
    }
  };

  const share = async () => {
    setError(null);
    try {
      await navigator.share({
        title: "Join the BrightClean crew",
        text: "BrightClean invited you to join the crew on ClearSweep. Set up your account here:",
        url,
      });
    } catch (e) {
      // Closing the share sheet isn't an error.
      if ((e as { name?: string })?.name !== "AbortError") setError("Sharing didn't work — copy the link instead.");
    }
  };

  return (
    <div className="rounded-2xl border border-emerald-200 bg-emerald-50 p-4">
      <p className="flex items-center gap-2 font-extrabold text-emerald-950">
        <Check className="h-5 w-5 shrink-0 text-emerald-600" /> Invite ready
      </p>
      <p className="mt-1 text-sm text-emerald-900">
        Send this link to <strong className="[overflow-wrap:anywhere]">{invite.email}</strong>. They must sign up with that email.
      </p>
      <p className="mt-3 select-all [overflow-wrap:anywhere] rounded-xl border border-emerald-200 bg-white px-3 py-2.5 font-mono text-[13px] leading-snug text-ink" data-testid="invite-link">
        {url}
      </p>
      <div className="mt-3 flex gap-2">
        <Button full onClick={copy} disabled={!url}>
          {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
          {copied ? "Copied" : "Copy"}
        </Button>
        {canShare && (
          <Button variant="dark" full onClick={share} disabled={!url}>
            <Share2 className="h-4 w-4" /> Share
          </Button>
        )}
      </div>
      {error && <p role="alert" className="mt-2 text-sm font-medium text-danger">{error}</p>}
      <p className="mt-3 text-xs font-semibold text-emerald-900">
        This link is shown only once. If it gets lost, invite the same email again to make a new one. {daysLeft(invite.expires_at)}.
      </p>
      <button type="button" onClick={onDone} className="mt-1 inline-flex min-h-10 items-center text-sm font-bold text-emerald-900 underline">
        Done — I&apos;ve sent it
      </button>
    </div>
  );
}

export default function OwnerCrewPage() {
  const [list, setList] = useState<CrewList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const [email, setEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [touched, setTouched] = useState(false);
  const [inviting, setInviting] = useState(false);
  const [inviteError, setInviteError] = useState<string | null>(null);
  const [created, setCreated] = useState<CrewInviteCreated | null>(null);

  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<CrewMember | null>(null);

  const load = useCallback(async () => {
    try {
      const { data, error } = await supabase().rpc("list_crew");
      if (error) throw error;
      setList(parseList(data));
      setLoadError(null);
    } catch (e) {
      setLoadError(rpcErrorMessage(e, LOAD_FALLBACK));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  const emailErr = emailError(email);
  const invite = async (e: React.FormEvent) => {
    e.preventDefault();
    setTouched(true);
    setInviteError(null);
    if (emailErr) return;
    setInviting(true);
    try {
      const { data, error } = await supabase().rpc("invite_crew", { p_email: normalizeEmail(email), p_full_name: fullName.trim() });
      if (error) throw error;
      const d = data as Partial<CrewInviteCreated> | null;
      if (!d || typeof d.token !== "string" || !d.id) throw new Error("no token");
      setCreated({ id: d.id, token: d.token, email: d.email ?? normalizeEmail(email), expires_at: d.expires_at ?? new Date(Date.now() + 14 * 86_400_000).toISOString() });
      setEmail("");
      setFullName("");
      setTouched(false);
      void load();
    } catch (err) {
      setInviteError(rpcErrorMessage(err, "We couldn't create that invite. Please try again."));
    } finally {
      setInviting(false);
    }
  };

  const revoke = async (inv: CrewInvite) => {
    setBusyId(inv.id);
    setActionError(null);
    try {
      const { error } = await supabase().rpc("revoke_crew_invite", { p_id: inv.id });
      if (error) throw error;
      if (created?.id === inv.id) setCreated(null);
      await load();
    } catch (e) {
      setActionError(rpcErrorMessage(e, "We couldn't revoke that invite. Please try again."));
    } finally {
      setBusyId(null);
    }
  };

  const setActive = async (m: CrewMember, active: boolean) => {
    setBusyId(m.id);
    setActionError(null);
    try {
      const { error } = await supabase().rpc("set_crew_active", { p_user: m.id, p_active: active });
      if (error) throw error;
      setConfirm(null);
      await load();
    } catch (e) {
      setConfirm(null);
      setActionError(rpcErrorMessage(e, `We couldn't ${active ? "reactivate" : "deactivate"} ${m.full_name}. Please try again.`));
    } finally {
      setBusyId(null);
    }
  };

  if (loading) return <PageLoader />;

  const members = list?.members ?? [];
  const invites = list?.invites ?? [];

  return (
    <div className="space-y-4">
      <div className="pt-1">
        <p className="text-xs font-bold uppercase tracking-wider text-brand">BrightClean · Owner</p>
        <h1 className="text-[26px] font-black leading-tight tracking-tight">Crew</h1>
        <p className="mt-1 text-sm text-ink-3">Only people you invite here can see and claim jobs.</p>
      </div>

      <Panel
        title={
          <span className="flex items-center gap-2">
            <UserPlus className="h-5 w-5 text-brand" /> Invite a cleaner
          </span>
        }
      >
        <form onSubmit={invite} noValidate className="space-y-3">
          <TextField
            label="Email"
            name="crew-email"
            type="email"
            inputMode="email"
            autoComplete="off"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            placeholder="cleaner@example.com"
            value={email}
            onChange={setEmail}
            error={touched ? emailErr : null}
            disabled={inviting}
          />
          <TextField
            label="Name"
            name="crew-name"
            autoComplete="off"
            autoCapitalize="words"
            placeholder="First and last name"
            value={fullName}
            onChange={setFullName}
            maxLength={80}
            disabled={inviting}
          />
          <ErrorNote>{inviteError}</ErrorNote>
          <Button type="submit" full loading={inviting}>
            <Send className="h-4 w-4" /> Create invite link
          </Button>
          <p className="text-xs text-ink-3">
            You&apos;ll get a link to text or email them yourself. Automatic invite emails are coming soon.
          </p>
        </form>
        {created && (
          <div className="mt-4">
            <InviteLinkCard invite={created} onDone={() => setCreated(null)} />
          </div>
        )}
      </Panel>

      {loadError && (
        <div className="space-y-2">
          <ErrorNote>{loadError}</ErrorNote>
          <Button variant="secondary" full onClick={() => { setLoading(true); void load(); }}>
            Try again
          </Button>
        </div>
      )}
      <ErrorNote>{actionError}</ErrorNote>

      {list && (
        <>
          <Panel
            title={
              <span className="flex items-center gap-2">
                <Mail className="h-5 w-5 text-brand" /> Pending invites
                {invites.length > 0 && <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-bold text-ink-2">{invites.length}</span>}
              </span>
            }
          >
            {invites.length === 0 ? (
              <p className="text-sm text-ink-3">No invites waiting.</p>
            ) : (
              <ul className="divide-y divide-line/70">
                {invites.map((inv) => (
                  <li key={inv.id} className="flex items-center gap-3 py-3 first:pt-0 last:pb-0">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-bold">{inv.full_name || inv.email}</p>
                      {inv.full_name && <p className="truncate text-sm text-ink-2">{inv.email}</p>}
                      <p className="text-xs text-ink-3">
                        Sent {timeAgo(inv.created_at)} · {daysLeft(inv.expires_at)}
                      </p>
                    </div>
                    <Button variant="secondary" className="h-10 shrink-0 px-4 text-sm" loading={busyId === inv.id} disabled={!!busyId} onClick={() => revoke(inv)}>
                      Revoke
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          <Panel
            title={
              <span className="flex items-center gap-2">
                <Users className="h-5 w-5 text-brand" /> Crew
                {members.length > 0 && <span className="rounded-full bg-surface-2 px-2 py-0.5 text-xs font-bold text-ink-2">{members.length}</span>}
              </span>
            }
          >
            {members.length === 0 ? (
              <p className="text-sm text-ink-3">No crew yet. Invite your first cleaner above.</p>
            ) : (
              <ul className="divide-y divide-line/70">
                {members.map((m) => (
                  <li key={m.id} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-start gap-3">
                      <span
                        className={clsx(
                          "flex h-10 w-10 shrink-0 items-center justify-center rounded-full text-xs font-extrabold",
                          m.crew_active ? "bg-brand-soft text-brand-dark" : "bg-surface-2 text-ink-3",
                        )}
                      >
                        {initialsOf(m.full_name) || "?"}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <p className={clsx("min-w-0 truncate font-bold", !m.crew_active && "text-ink-3")}>{m.full_name}</p>
                          {!m.crew_active ? (
                            <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-bold text-zinc-600">Deactivated</span>
                          ) : m.online ? (
                            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800">Online</span>
                          ) : (
                            <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-bold text-ink-3">Offline</span>
                          )}
                        </div>
                        {m.email && <p className="truncate text-sm text-ink-2">{m.email}</p>}
                        <p className="text-xs text-ink-3">
                          {m.phone ? `${formatPhone(m.phone)} · ` : ""}
                          {m.jobs_completed} job{m.jobs_completed === 1 ? "" : "s"} completed
                        </p>
                      </div>
                    </div>
                    <div className="mt-2.5 flex gap-2 pl-[52px] max-[359px]:pl-0">
                      {m.phone && (
                        <a
                          href={`tel:${m.phone}`}
                          aria-label={`Call ${m.full_name} at ${formatPhone(m.phone)}`}
                          className="flex h-10 min-w-0 flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full bg-surface-2 px-3 text-sm font-semibold text-ink hover:bg-line"
                        >
                          <Phone className="h-4 w-4 shrink-0" /> Call
                        </a>
                      )}
                      {m.crew_active ? (
                        <Button variant="secondary" className="h-10 flex-1 px-3 text-sm" disabled={!!busyId} onClick={() => setConfirm(m)}>
                          Deactivate
                        </Button>
                      ) : (
                        <Button variant="dark" className="h-10 flex-1 px-3 text-sm" loading={busyId === m.id} disabled={!!busyId} onClick={() => setActive(m, true)}>
                          Reactivate
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </Panel>
        </>
      )}

      <Sheet
        open={!!confirm}
        onClose={() => busyId || setConfirm(null)}
        title={confirm ? `Deactivate ${confirm.full_name}?` : undefined}
        footer={
          <div className="flex gap-2">
            <Button variant="secondary" full disabled={!!busyId} onClick={() => setConfirm(null)}>
              Cancel
            </Button>
            <Button variant="danger" full loading={!!confirm && busyId === confirm.id} onClick={() => confirm && setActive(confirm, false)}>
              Deactivate
            </Button>
          </div>
        }
      >
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-ink-2">
          <li>They go offline and can&apos;t see or claim open jobs.</li>
          <li>Jobs they&apos;ve already accepted stay assigned to them.</li>
          <li>You can reactivate them at any time.</li>
        </ul>
      </Sheet>
    </div>
  );
}
