"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { BadgeCheck, Check, Copy, Mail, MailCheck, Phone, Send, Share2, ShieldCheck, UserPlus, Users } from "lucide-react";
import { Button, ErrorNote, PageLoader, Spinner } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { TextField } from "@/components/auth/AuthUI";
import { Panel, Toggle } from "@/components/owner/OwnerUI";
import { VettingSheet } from "@/components/owner/VettingSheet";
import { emailInvite, inviteEmailConfigured } from "@/components/owner/inviteEmailClient";
import { opsRpc } from "@/components/ops/rpc";
import { supabase } from "@/lib/supabase";
import { emailError, formatPhone, initialsOf, invitePath, normalizeEmail, rpcErrorMessage } from "@/lib/authLogic";
import { badgeLabels, parseVetting } from "@/lib/firstSteps";
import { timeAgo } from "@/lib/format";
import { IS_DEMO } from "@/lib/mode";
import { opsErrorMessage } from "@/lib/ops";
import type { CrewInvite, CrewInviteCreated, CrewList, CrewMember, CrewVetting } from "@/lib/types";
import { num } from "@/lib/types";

const LOAD_FALLBACK = "We couldn't load your crew. Please try again.";

function parseList(data: unknown): CrewList {
  const d = (data ?? {}) as { members?: unknown; invites?: unknown; require_vetting?: unknown };
  const members = (Array.isArray(d.members) ? d.members : []) as CrewMember[];
  const invites = (Array.isArray(d.invites) ? d.invites : []) as CrewInvite[];
  return {
    members: members
      .map((m) => ({
        ...m,
        full_name: m.full_name || "Crew member",
        crew_active: m.crew_active !== false,
        online: !!m.online,
        jobs_completed: num(m.jobs_completed),
        // Absent on a database without cleaner vetting: the checklist then stays hidden.
        vetting: parseVetting(m.vetting),
      }))
      .sort((a, b) => Number(b.crew_active) - Number(a.crew_active) || a.full_name.localeCompare(b.full_name)),
    invites: invites.map((i) => ({ ...i, emailed_at: typeof i.emailed_at === "string" ? i.emailed_at : null })),
    ...(typeof d.require_vetting === "boolean" ? { require_vetting: d.require_vetting } : {}),
  };
}

/** What happened to the invite email: not attempted here, on its way, sent, or not sent (with the server's reason, if any). */
type MailState = { kind: "off" } | { kind: "sending" } | { kind: "sent" } | { kind: "failed"; message: string | null };

function daysLeft(iso: string) {
  const d = Math.ceil((new Date(iso).getTime() - Date.now()) / 86_400_000);
  return d <= 0 ? "Expires today" : d === 1 ? "Expires tomorrow" : `Expires in ${d} days`;
}

/** The one-time invite link with Copy / Share. The token is never shown again after this card closes. */
function InviteLinkCard({ invite, mail, onDone }: { invite: CrewInviteCreated; mail: MailState; onDone: () => void }) {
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
        {mail.kind === "sent" ? <MailCheck className="h-5 w-5 shrink-0 text-emerald-600" /> : <Check className="h-5 w-5 shrink-0 text-emerald-600" />}
        {mail.kind === "sent" ? "Invite emailed" : "Invite ready"}
      </p>
      {mail.kind === "sent" ? (
        <p role="status" className="mt-1 text-sm text-emerald-900">
          We emailed the invite to <strong className="[overflow-wrap:anywhere]">{invite.email}</strong>. Here is the link too, in case you want to text
          it. They must sign up with that email.
        </p>
      ) : (
        <p className="mt-1 text-sm text-emerald-900">
          Send this link to <strong className="[overflow-wrap:anywhere]">{invite.email}</strong>. They must sign up with that email.
        </p>
      )}
      {mail.kind === "sending" && (
        <p role="status" className="mt-2 flex items-center gap-2 text-sm font-semibold text-emerald-900">
          <Spinner className="h-4 w-4 text-emerald-700" /> Emailing the invite…
        </p>
      )}
      {mail.kind === "failed" && (
        <p role="alert" className="mt-2 rounded-xl bg-amber-100 px-3 py-2 text-sm font-semibold text-amber-900">
          {mail.message ?? "We couldn't email the invite this time."} Send them the link below yourself.
        </p>
      )}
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
      <button type="button" onClick={onDone} className="mt-1 inline-flex min-h-10 min-w-11 items-center text-sm font-bold text-emerald-900 underline">
        {mail.kind === "sent" ? "Done" : <>Done — I&apos;ve sent it</>}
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

  // Invite emails: only where this site is set up to send them (never the public demo).
  const [emails, setEmails] = useState(false);
  const [mail, setMail] = useState<MailState>({ kind: "off" });
  const [resent, setResent] = useState<{ id: string; ok: boolean; text: string } | null>(null);
  useEffect(() => {
    let alive = true;
    void inviteEmailConfigured().then((on) => alive && setEmails(on));
    return () => {
      alive = false;
    };
  }, []);

  // Cleaner checks.
  const [vetting, setVetting] = useState<CrewMember | null>(null);
  const [requireBusy, setRequireBusy] = useState(false);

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
      const id = d.id;
      setCreated({ id, token: d.token, email: d.email ?? normalizeEmail(email), expires_at: d.expires_at ?? new Date(Date.now() + 14 * 86_400_000).toISOString() });
      setEmail("");
      setFullName("");
      setTouched(false);
      setResent(null);
      if (emails) {
        // The link is already on screen: the email is sent alongside it, and a failure only says so.
        setMail({ kind: "sending" });
        void emailInvite(id).then((r) => {
          setMail(r.sent ? { kind: "sent" } : { kind: "failed", message: r.message });
          if (r.sent) void load();
        });
      } else setMail({ kind: "off" });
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

  const emailAgain = async (inv: CrewInvite) => {
    setBusyId(`mail:${inv.id}`);
    setActionError(null);
    setResent(null);
    const r = await emailInvite(inv.id);
    setResent({ id: inv.id, ok: r.sent, text: r.sent ? "Invite emailed." : (r.message ?? "We couldn't email that invite. Try again in a moment.") });
    if (r.sent) await load();
    setBusyId(null);
  };

  const setRequired = async (on: boolean) => {
    setRequireBusy(true);
    setActionError(null);
    const { error } = await opsRpc("owner_set_require_vetting", { p_on: on });
    if (error) setActionError(opsErrorMessage(error));
    else setList((l) => (l ? { ...l, require_vetting: on } : l));
    setRequireBusy(false);
  };

  const vettingSaved = (id: string, v: CrewVetting) =>
    setList((l) => (l ? { ...l, members: l.members.map((m) => (m.id === id ? { ...m, vetting: v } : m)) } : l));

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
  // Cleaner checks exist only on a database that reports them.
  const hasVetting = typeof list?.require_vetting === "boolean";
  const required = list?.require_vetting === true;
  const notCleared = members.filter((m) => m.crew_active && m.vetting && !m.vetting.cleared).length;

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
            <Send className="h-4 w-4" /> {emails ? "Email invite" : "Create invite link"}
          </Button>
          <p className="text-xs text-ink-3">
            {emails
              ? "We'll email them the invite, and show you the link as well in case you'd rather text it."
              : IS_DEMO
                ? "You'll get a link to text or email them yourself. The demo doesn't send emails."
                : "You'll get a link to text or email them yourself. Invite emails aren't set up on this site yet."}
          </p>
        </form>
        {created && (
          <div className="mt-4">
            <InviteLinkCard invite={created} mail={mail} onDone={() => setCreated(null)} />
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
                  <li key={inv.id} className="py-3 first:pt-0 last:pb-0">
                    <div className="flex items-center gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="truncate font-bold">{inv.full_name || inv.email}</p>
                        {inv.full_name && <p className="truncate text-sm text-ink-2">{inv.email}</p>}
                        <p className="text-xs text-ink-3">
                          {inv.emailed_at ? `Emailed ${timeAgo(inv.emailed_at)}` : emails ? `Created ${timeAgo(inv.created_at)} · not emailed` : `Sent ${timeAgo(inv.created_at)}`} ·{" "}
                          {daysLeft(inv.expires_at)}
                        </p>
                      </div>
                      {!emails && (
                        <Button variant="secondary" className="h-10 shrink-0 px-4 text-sm" loading={busyId === inv.id} disabled={!!busyId} onClick={() => revoke(inv)}>
                          Revoke
                        </Button>
                      )}
                    </div>
                    {emails && (
                      <div className="mt-2.5 flex gap-2">
                        <Button variant="secondary" className="h-10 min-w-0 flex-1 whitespace-nowrap px-3 text-sm" loading={busyId === `mail:${inv.id}`} disabled={!!busyId} onClick={() => emailAgain(inv)}>
                          {busyId !== `mail:${inv.id}` && <Mail className="h-4 w-4 shrink-0" />} {inv.emailed_at ? "Email again" : "Email invite"}
                        </Button>
                        <Button variant="secondary" className="h-10 min-w-0 flex-1 px-3 text-sm" loading={busyId === inv.id} disabled={!!busyId} onClick={() => revoke(inv)}>
                          Revoke
                        </Button>
                      </div>
                    )}
                    {resent?.id === inv.id &&
                      (resent.ok ? (
                        <p role="status" className="mt-2 flex items-center gap-1.5 text-sm font-semibold text-emerald-800">
                          <MailCheck className="h-4 w-4 shrink-0" /> {resent.text}
                        </p>
                      ) : (
                        <p role="alert" className="mt-2 text-sm font-semibold text-danger">
                          {resent.text}
                        </p>
                      ))}
                  </li>
                ))}
              </ul>
            )}
          </Panel>

          {hasVetting && (
            <Panel
              title={
                <span className="flex items-center gap-2">
                  <ShieldCheck className="h-5 w-5 text-brand" /> Cleaner checks
                </span>
              }
            >
              <div className="flex items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="font-bold leading-snug">Require checks before a cleaner takes a clean</p>
                  <p className="mt-0.5 text-sm text-ink-3">
                    When this is on, a cleaner needs both an ID check and a background check on file to accept a clean or be assigned one.
                  </p>
                </div>
                <Toggle label="Require ID and background checks" on={required} disabled={requireBusy} onChange={setRequired} />
              </div>
              {required && notCleared > 0 && (
                <p role="status" className="mt-3 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
                  <b>
                    {notCleared} active cleaner{notCleared === 1 ? "" : "s"}
                  </b>{" "}
                  can&apos;t take new cleans yet. Cleans they already hold stay with them. Open <b>Checks</b> below to record what you have on file.
                </p>
              )}
              <p className="mt-3 text-xs text-ink-3">
                Customers see “ID checked · Background checked” next to their cleaner once you have recorded them. You do the checking; ClearSweep keeps
                the record.
              </p>
            </Panel>
          )}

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
                        {m.vetting && (
                          <p className="mt-1.5 flex flex-wrap gap-1.5">
                            {badgeLabels(m.vetting).map((b) => (
                              <span key={b} className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                                <BadgeCheck className="h-3 w-3" /> {b}
                              </span>
                            ))}
                            {!m.vetting.cleared && (
                              <span className={clsx("rounded-full px-2 py-0.5 text-[11px] font-bold", required ? "bg-amber-100 text-amber-900" : "bg-surface-2 text-ink-3")}>
                                {!m.vetting.id_checked && !m.vetting.background_checked ? "No checks on file" : m.vetting.id_checked ? "Background check missing" : "ID check missing"}
                              </span>
                            )}
                          </p>
                        )}
                      </div>
                    </div>
                    <div className="mt-3 flex flex-wrap gap-2">
                      {m.phone && (
                        <a
                          href={`tel:${m.phone}`}
                          aria-label={`Call ${m.full_name} at ${formatPhone(m.phone)}`}
                          className="flex h-11 min-w-[104px] flex-1 items-center justify-center gap-2 whitespace-nowrap rounded-full border border-zinc-300 bg-white px-4 text-sm font-bold text-ink shadow-sm hover:bg-surface-2 active:scale-[0.98]"
                        >
                          <Phone className="h-4 w-4 shrink-0" /> Call
                        </a>
                      )}
                      {m.vetting && (
                        <Button variant="secondary" className="h-11 min-w-[104px] flex-1 gap-2 px-4 text-sm font-bold border border-zinc-300 bg-white! shadow-sm hover:bg-surface-2!" disabled={!!busyId} onClick={() => setVetting(m)}>
                          <ShieldCheck className="h-4 w-4 shrink-0" /> Checks
                        </Button>
                      )}
                      {m.crew_active ? (
                        <Button variant="secondary" className="h-11 min-w-[104px] flex-1 px-4 text-sm font-bold border border-zinc-300 bg-white! shadow-sm hover:bg-surface-2!" disabled={!!busyId} onClick={() => setConfirm(m)}>
                          Deactivate
                        </Button>
                      ) : (
                        <Button variant="dark" className="h-11 min-w-[104px] flex-1 px-4 text-sm font-bold" loading={busyId === m.id} disabled={!!busyId} onClick={() => setActive(m, true)}>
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

      <VettingSheet member={vetting} required={required} onClose={() => setVetting(null)} onSaved={vettingSaved} />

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
