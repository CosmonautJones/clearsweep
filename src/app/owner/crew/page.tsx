"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { BadgeCheck, Banknote, Check, Copy, Download, Mail, MailCheck, Phone, Send, Share2, ShieldCheck, Star, UserPlus, Users } from "lucide-react";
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
import { errMsg, money, timeAgo } from "@/lib/format";
import { downloadCsv } from "@/lib/csv";
import { IS_DEMO } from "@/lib/mode";
import { isNotSetUp, opsErrorMessage } from "@/lib/ops";
import type { CrewInvite, CrewInviteCreated, CrewList, CrewMember, CrewVetting } from "@/lib/types";
import { num } from "@/lib/types";

type CrewTab = "roster" | "payroll";
type PayrollRange = "week" | "last_week" | "30d" | "all";
interface PayrollRow {
  crew_id: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  crew_active: boolean;
  jobs_count: number;
  active_jobs: number;
  base_amount: number;
  travel_amount: number;
  tips_amount: number;
  total_earned: number;
  paid_in_period: number;
  rating_avg: number | null;
  rating_count: number;
}

function isoDate(d: Date) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
function mondayOf(d = new Date()) {
  const s = new Date(d);
  s.setHours(0, 0, 0, 0);
  s.setDate(s.getDate() - ((s.getDay() + 6) % 7));
  return s;
}
function payrollDates(r: PayrollRange): { from: string | null; to: string | null; defaultFrom: string; defaultTo: string } {
  const now = new Date();
  const mon = mondayOf(now);
  if (r === "week") return { from: isoDate(mon), to: isoDate(now), defaultFrom: isoDate(mon), defaultTo: isoDate(now) };
  if (r === "last_week") {
    const start = new Date(mon);
    start.setDate(start.getDate() - 7);
    const end = new Date(mon);
    end.setDate(end.getDate() - 1);
    return { from: isoDate(start), to: isoDate(end), defaultFrom: isoDate(start), defaultTo: isoDate(end) };
  }
  if (r === "30d") {
    const start = new Date(now);
    start.setDate(start.getDate() - 29);
    return { from: isoDate(start), to: isoDate(now), defaultFrom: isoDate(start), defaultTo: isoDate(now) };
  }
  return { from: null, to: null, defaultFrom: isoDate(mon), defaultTo: isoDate(now) };
}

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
      <p className="mt-3 select-all [overflow-wrap:anywhere] rounded-xl border border-emerald-200 bg-card px-3 py-2.5 font-mono text-[13px] leading-snug text-ink" data-testid="invite-link">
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

  // Roster / Payroll tab & payroll ledger state.
  const [tab, setTab] = useState<CrewTab>("roster");
  const [payrollRange, setPayrollRange] = useState<PayrollRange>("week");
  const [payroll, setPayroll] = useState<PayrollRow[] | "missing" | null>(null);
  const [payrollErr, setPayrollErr] = useState<string | null>(null);
  const [payoutFor, setPayoutFor] = useState<PayrollRow | null>(null);
  const [payoutAmt, setPayoutAmt] = useState("");
  const [payoutMethod, setPayoutMethod] = useState("Direct deposit");
  const [payoutNote, setPayoutNote] = useState("");
  const [payoutBusy, setPayoutBusy] = useState(false);
  const [payoutErr, setPayoutErr] = useState<string | null>(null);
  const [payoutNotice, setPayoutNotice] = useState<string | null>(null);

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

  const loadPayroll = useCallback(async () => {
    setPayrollErr(null);
    const { from, to } = payrollDates(payrollRange);
    const { data, error: e } = await supabase().rpc("owner_crew_payroll", { p_from: from, p_to: to });
    if (e) {
      if (isNotSetUp(e)) setPayroll("missing");
      else setPayrollErr(errMsg(e));
      return;
    }
    setPayroll(
      (Array.isArray(data) ? (data as PayrollRow[]) : []).map((r) => ({
        ...r,
        jobs_count: Number(r.jobs_count) || 0,
        active_jobs: Number(r.active_jobs) || 0,
        base_amount: Number(r.base_amount) || 0,
        travel_amount: Number(r.travel_amount) || 0,
        tips_amount: Number(r.tips_amount) || 0,
        total_earned: Number(r.total_earned) || 0,
        paid_in_period: Number(r.paid_in_period) || 0,
        rating_avg: r.rating_avg == null ? null : Number(r.rating_avg),
        rating_count: Number(r.rating_count) || 0,
      })),
    );
  }, [payrollRange]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    void loadPayroll();
  }, [loadPayroll]);

  const payrollById = useMemo(() => {
    const m = new Map<string, PayrollRow>();
    if (Array.isArray(payroll)) for (const r of payroll) m.set(r.crew_id, r);
    return m;
  }, [payroll]);

  const openPayout = (r: PayrollRow) => {
    const owed = Math.max(0, Math.round((r.total_earned - r.paid_in_period) * 100) / 100);
    setPayoutFor(r);
    setPayoutAmt((owed > 0 ? owed : r.total_earned).toFixed(2));
    setPayoutMethod("Direct deposit");
    setPayoutNote("");
    setPayoutErr(null);
  };

  const recordPayout = async () => {
    if (!payoutFor) return;
    const amt = parseFloat(payoutAmt);
    if (!Number.isFinite(amt) || amt <= 0) {
      setPayoutErr("Enter a valid payout amount above $0");
      return;
    }
    const { from, to, defaultFrom, defaultTo } = payrollDates(payrollRange);
    setPayoutBusy(true);
    setPayoutErr(null);
    const { error: e } = await supabase().rpc("owner_record_payout", {
      p_crew_id: payoutFor.crew_id,
      p_from: from ?? defaultFrom,
      p_to: to ?? defaultTo,
      p_amount: Math.round(amt * 100) / 100,
      p_method: payoutMethod.trim() || "Payroll",
      p_note: payoutNote.trim() || null,
    });
    setPayoutBusy(false);
    if (e) {
      setPayoutErr(errMsg(e));
      return;
    }
    setPayoutNotice(`Recorded ${money(amt)} payout for ${payoutFor.full_name}.`);
    setPayoutFor(null);
    void loadPayroll();
  };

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
      <div className="flex flex-wrap items-end justify-between gap-2 pt-1">
        <div>
          <p className="text-xs font-bold uppercase tracking-wider text-brand">BrightClean · Owner</p>
          <h1 className="text-[26px] font-black leading-tight tracking-tight">Crew</h1>
          <p className="mt-1 text-sm text-ink-3">Only people you invite here can see and claim jobs.</p>
        </div>
        {payroll !== "missing" && (
          <div role="tablist" aria-label="Crew views" className="inline-flex rounded-full border border-line bg-surface p-0.5">
            {(
              [
                { id: "roster", label: "Roster" },
                { id: "payroll", label: "Payroll" },
              ] as { id: CrewTab; label: string }[]
            ).map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={tab === t.id}
                onClick={() => setTab(t.id)}
                className={clsx(
                  "h-9 rounded-full px-4 text-xs font-bold transition",
                  tab === t.id ? "bg-ink text-on-ink" : "text-ink-2 hover:text-ink",
                )}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
      </div>

      {tab === "payroll" && payroll !== "missing" ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div role="group" aria-label="Payroll period" className="flex flex-wrap gap-1.5">
              {(
                [
                  { id: "week", label: "This week" },
                  { id: "last_week", label: "Last week" },
                  { id: "30d", label: "Last 30 days" },
                  { id: "all", label: "All time" },
                ] as { id: PayrollRange; label: string }[]
              ).map((r) => (
                <button
                  key={r.id}
                  type="button"
                  aria-pressed={payrollRange === r.id}
                  onClick={() => setPayrollRange(r.id)}
                  className={clsx(
                    "h-9 rounded-full border px-3 text-xs font-bold transition",
                    payrollRange === r.id ? "border-ink bg-ink text-on-ink" : "border-line bg-card text-ink-2 hover:bg-surface-2",
                  )}
                >
                  {r.label}
                </button>
              ))}
            </div>
            {Array.isArray(payroll) && payroll.length > 0 && (
              <Button
                variant="secondary"
                size="sm"
                onClick={() =>
                  downloadCsv(
                    `clearsweep-payroll-${payrollRange}-${new Date().toISOString().slice(0, 10)}.csv`,
                    ["Cleaner", "Email", "Completed Jobs", "Cleaning", "Travel", "Tips", "Total Earned", "Recorded Paid", "Remaining"],
                    payroll.map((r) => [
                      r.full_name,
                      r.email ?? "",
                      r.jobs_count,
                      r.base_amount.toFixed(2),
                      r.travel_amount.toFixed(2),
                      r.tips_amount.toFixed(2),
                      r.total_earned.toFixed(2),
                      r.paid_in_period.toFixed(2),
                      Math.max(0, r.total_earned - r.paid_in_period).toFixed(2),
                    ]),
                  )
                }
              >
                <Download className="h-4 w-4" /> Export CSV
              </Button>
            )}
          </div>

          <ErrorNote>{payrollErr}</ErrorNote>
          {payoutNotice && (
            <p role="status" className="flex items-center gap-2 rounded-xl bg-emerald-50 px-3 py-2 text-sm font-semibold text-emerald-900">
              <Check className="h-4 w-4 shrink-0" /> {payoutNotice}
            </p>
          )}

          {!Array.isArray(payroll) ? (
            <div className="flex justify-center py-8">
              <Spinner />
            </div>
          ) : (
            <>
              <div className="grid grid-cols-3 gap-2 rounded-2xl bg-hero p-3.5 text-white">
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-white/60">Total earned</p>
                  <p className="text-lg font-black tabular-nums">
                    {money(payroll.reduce((s, r) => s + r.total_earned, 0))}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-white/60">Tips (100%)</p>
                  <p className="text-lg font-black tabular-nums text-amber-300">
                    {money(payroll.reduce((s, r) => s + r.tips_amount, 0))}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] font-bold uppercase tracking-wider text-white/60">Recorded paid</p>
                  <p className="text-lg font-black tabular-nums text-emerald-400">
                    {money(payroll.reduce((s, r) => s + r.paid_in_period, 0))}
                  </p>
                </div>
              </div>

              <Panel title="Per-cleaner earnings">
                {payroll.length === 0 ? (
                  <p className="text-sm text-ink-3">No crew members yet.</p>
                ) : (
                  <ul className="divide-y divide-line/70">
                    {payroll.map((r) => {
                      const remaining = Math.max(0, Math.round((r.total_earned - r.paid_in_period) * 100) / 100);
                      return (
                        <li key={r.crew_id} className="py-3 first:pt-0 last:pb-0">
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <p className="font-extrabold">{r.full_name}</p>
                              <p className="text-xs text-ink-3">
                                {r.jobs_count} job{r.jobs_count === 1 ? "" : "s"} · Clean {money(r.base_amount)} · Travel {money(r.travel_amount)}
                                {r.tips_amount > 0 ? ` · Tips ${money(r.tips_amount)}` : ""}
                              </p>
                            </div>
                            <div className="text-right">
                              <p className="text-base font-black tabular-nums">{money(r.total_earned)}</p>
                              <p className="text-[11px] text-ink-3">
                                Paid {money(r.paid_in_period)}
                                {remaining > 0 ? ` · Owed ${money(remaining)}` : ""}
                              </p>
                            </div>
                          </div>
                          <div className="mt-2 flex justify-end">
                            <Button
                              variant={remaining > 0 ? "primary" : "secondary"}
                              size="sm"
                              onClick={() => openPayout(r)}
                            >
                              <Banknote className="h-4 w-4" /> Record payout
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Panel>
            </>
          )}
        </div>
      ) : (
        <>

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
                            <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-bold text-ink-2">Deactivated</span>
                          ) : m.online ? (
                            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800">Online</span>
                          ) : (
                            <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[11px] font-bold text-ink-3">Offline</span>
                          )}
                        </div>
                        {m.email && <p className="truncate text-sm text-ink-2">{m.email}</p>}
                        <p className="flex flex-wrap items-center gap-x-1.5 text-xs text-ink-3">
                          {m.phone && <span>{formatPhone(m.phone)} ·</span>}
                          <span>
                            {m.jobs_completed} job{m.jobs_completed === 1 ? "" : "s"} completed
                          </span>
                          {(payrollById.get(m.id)?.active_jobs ?? 0) > 0 && (
                            <span className="font-semibold text-ink-2">
                              · {payrollById.get(m.id)!.active_jobs} active
                            </span>
                          )}
                          {payrollById.get(m.id)?.rating_avg != null && (
                            <span className="inline-flex items-center gap-0.5 font-semibold text-ink-2">
                              · <Star className="h-3 w-3 fill-amber-400 text-amber-400" aria-hidden />
                              {payrollById.get(m.id)!.rating_avg!.toFixed(1)} ({payrollById.get(m.id)!.rating_count})
                            </span>
                          )}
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
                          className="flex h-11 min-w-[96px] flex-1 items-center justify-center gap-1.5 whitespace-nowrap rounded-full border border-zinc-300 bg-card px-3 text-sm font-bold text-ink shadow-sm hover:bg-surface-2 active:scale-[0.98]"
                        >
                          <Phone className="h-4 w-4 shrink-0" /> Call
                        </a>
                      )}
                      {m.vetting && (
                        <Button variant="secondary" className="h-11 min-w-[96px] flex-1 gap-1.5 px-3 text-sm font-bold border border-zinc-300 bg-card! shadow-sm hover:bg-surface-2!" disabled={!!busyId} onClick={() => setVetting(m)}>
                          <ShieldCheck className="h-4 w-4 shrink-0" /> Checks
                        </Button>
                      )}
                      {m.crew_active ? (
                        <Button variant="secondary" className="h-11 min-w-[96px] flex-1 px-3 text-sm font-bold border border-zinc-300 bg-card! shadow-sm hover:bg-surface-2!" disabled={!!busyId} onClick={() => setConfirm(m)}>
                          Deactivate
                        </Button>
                      ) : (
                        <Button variant="dark" className="h-11 min-w-[96px] flex-1 px-3 text-sm font-bold" loading={busyId === m.id} disabled={!!busyId} onClick={() => setActive(m, true)}>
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
        {confirm && (payrollById.get(confirm.id)?.active_jobs ?? 0) > 0 && (
          <p role="status" className="mb-3 rounded-xl bg-amber-50 px-3 py-2 text-sm font-semibold text-amber-900">
            {confirm.full_name} currently has {payrollById.get(confirm.id)!.active_jobs} active clean
            {payrollById.get(confirm.id)!.active_jobs === 1 ? "" : "s"}. Reassign those on the Jobs tab if needed.
          </p>
        )}
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-ink-2">
          <li>They go offline and can&apos;t see or claim open jobs.</li>
          <li>Jobs they&apos;ve already accepted stay assigned to them.</li>
          <li>You can reactivate them at any time.</li>
        </ul>
      </Sheet>
        </>
      )}

      <Sheet
        open={!!payoutFor}
        onClose={() => !payoutBusy && setPayoutFor(null)}
        disableClose={payoutBusy}
        title={payoutFor ? `Record payout · ${payoutFor.full_name}` : undefined}
        footer={
          <div className="flex gap-2">
            <Button variant="secondary" full disabled={payoutBusy} onClick={() => setPayoutFor(null)}>
              Cancel
            </Button>
            <Button full loading={payoutBusy} onClick={recordPayout}>
              Save payout
            </Button>
          </div>
        }
      >
        <div className="space-y-3">
          <p className="text-xs text-ink-3">
            Records a payroll disbursement for ClearSweep&apos;s ledger and notifies the cleaner. BrightClean transfers funds outside the app.
          </p>
          <label className="block">
            <span className="text-xs font-semibold text-ink-2">Amount ($)</span>
            <input
              type="number"
              inputMode="decimal"
              step="0.01"
              min="0.01"
              value={payoutAmt}
              onChange={(e) => setPayoutAmt(e.target.value)}
              className="mt-1 h-11 w-full rounded-xl border border-line bg-card px-3 text-base font-bold tabular-nums outline-none focus:border-brand"
            />
          </label>
          <label className="block">
            <span className="text-xs font-semibold text-ink-2">Payment method</span>
            <input
              type="text"
              value={payoutMethod}
              onChange={(e) => setPayoutMethod(e.target.value)}
              maxLength={60}
              placeholder="Direct deposit, Gusto, Check, Venmo…"
              className="mt-1 h-11 w-full rounded-xl border border-line bg-card px-3 text-sm outline-none focus:border-brand"
            />
          </label>
          <label className="block">
            <span className="text-xs font-semibold text-ink-2">Note (optional)</span>
            <input
              type="text"
              value={payoutNote}
              onChange={(e) => setPayoutNote(e.target.value)}
              maxLength={300}
              placeholder="Pay period reference or check #"
              className="mt-1 h-11 w-full rounded-xl border border-line bg-card px-3 text-sm outline-none focus:border-brand"
            />
          </label>
          <ErrorNote>{payoutErr}</ErrorNote>
        </div>
      </Sheet>
    </div>
  );
}
