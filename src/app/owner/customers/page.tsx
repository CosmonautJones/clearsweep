"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import {
  AlertTriangle,
  CalendarClock,
  CheckCircle2,
  ChevronRight,
  CreditCard,
  Crown,
  Download,
  Home,
  Mail,
  MapPin,
  Minus,
  Phone,
  Plus,
  Search,
  Sparkles,
  Users,
} from "lucide-react";
import { Button, EmptyState, ErrorNote, PageLoader, Pill, Spinner, StatusBadge } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { LoadMore } from "@/components/ui/LoadMore";
import { supabase } from "@/lib/supabase";
import { formatPhone, initialsOf } from "@/lib/authLogic";
import { BOOKING_LABEL, errMsg, money, windowLabel } from "@/lib/format";
import { cardLabel } from "@/lib/payments/receipt";
import { downloadCsv } from "@/lib/csv";
import type { BookingType, JobStatus, Profile } from "@/lib/types";

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

type CustomerFilter = "all" | "subscribers" | "unpaid" | "new";

interface CustomerRow {
  id: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  home_sqft: number | null;
  home_bedrooms: number | null;
  home_bathrooms: number | null;
  subscription_status: "none" | "active";
  subscription_plan: string | null;
  recurring_paused: boolean;
  visit_weekday: number | null;
  visit_window: "morning" | "afternoon" | null;
  clean_credits: number;
  plan_visits_completed: number;
  baseline_job_id: string | null;
  card_brand: string | null;
  card_last4: string | null;
  created_at: string;
  total_jobs: number;
  completed_jobs: number;
  total_spend: number;
  last_job_at: string | null;
  unpaid_count: number;
}

interface CustomerJobSummary {
  id: string;
  status: JobStatus;
  booking_type: BookingType;
  service_tier: string;
  scheduled_window: string;
  estimated_price: number;
  tip_amount: number;
  balance_status: string | null;
  deposit_status: string | null;
  address: string;
  crew_name: string | null;
}

interface CustomerDetail {
  profile: Profile & { email?: string | null };
  jobs: CustomerJobSummary[];
}

const FILTERS: { id: CustomerFilter; label: string }[] = [
  { id: "all", label: "All clients" },
  { id: "subscribers", label: "Plan members" },
  { id: "unpaid", label: "Unpaid" },
  { id: "new", label: "Needs baseline" },
];

const PAGE_LIMIT = 30;

export default function OwnerCustomersPage() {
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [filter, setFilter] = useState<CustomerFilter>("all");
  const [rows, setRows] = useState<CustomerRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [detail, setDetail] = useState<CustomerDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailErr, setDetailErr] = useState<string | null>(null);

  // Credit adjustment inside detail sheet
  const [creditDelta, setCreditDelta] = useState(1);
  const [creditReason, setCreditReason] = useState("");
  const [creditBusy, setCreditBusy] = useState(false);
  const [creditMsg, setCreditMsg] = useState<{ ok: boolean; text: string } | null>(null);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(search.trim()), 250);
    return () => clearTimeout(t);
  }, [search]);

  const load = useCallback(
    async (offset = 0, append = false) => {
      if (append) setLoadingMore(true);
      else setLoading(true);
      setError(null);
      const { data, error: e } = await supabase().rpc("owner_list_customers", {
        p_search: debounced || null,
        p_filter: filter,
        p_limit: PAGE_LIMIT,
        p_offset: offset,
      });
      if (e) {
        setError(errMsg(e));
      } else if (data && typeof data === "object") {
        const d = data as { total?: number; rows?: CustomerRow[] };
        const incoming = Array.isArray(d.rows) ? d.rows : [];
        setTotal(Number(d.total) || 0);
        setRows((prev) => (append ? [...prev, ...incoming] : incoming));
      }
      setLoading(false);
      setLoadingMore(false);
    },
    [debounced, filter],
  );

  useEffect(() => {
    void load(0, false);
  }, [load]);

  const openCustomer = useCallback(async (id: string) => {
    setSelectedId(id);
    setDetail(null);
    setDetailErr(null);
    setDetailLoading(true);
    setCreditDelta(1);
    setCreditReason("");
    setCreditMsg(null);
    const { data, error: e } = await supabase().rpc("owner_customer_detail", { p_customer_id: id });
    setDetailLoading(false);
    if (e) {
      setDetailErr(errMsg(e));
    } else if (data && typeof data === "object") {
      setDetail(data as CustomerDetail);
    }
  }, []);

  const submitCredits = async () => {
    if (!selectedId || !creditDelta) return;
    setCreditBusy(true);
    setCreditMsg(null);
    const { data, error: e } = await supabase().rpc("owner_adjust_credits", {
      p_customer_id: selectedId,
      p_delta: creditDelta,
      p_reason: creditReason.trim() || (creditDelta > 0 ? "Owner adjustment" : "Credit adjustment"),
    });
    setCreditBusy(false);
    if (e) {
      setCreditMsg({ ok: false, text: errMsg(e) });
      return;
    }
    const nextCredits = Number(data) || 0;
    setCreditMsg({ ok: true, text: `Updated — client now has ${nextCredits} deep-clean credit${nextCredits === 1 ? "" : "s"}.` });
    setCreditReason("");
    await openCustomer(selectedId);
    void load(0, false);
  };

  const exportCsv = () => {
    downloadCsv(
      `clearsweep-clients-${new Date().toISOString().slice(0, 10)}.csv`,
      ["Name", "Email", "Phone", "Address", "Plan", "Credits", "Completed Jobs", "Total Spend", "Unpaid"],
      rows.map((r) => [
        r.full_name,
        r.email ?? "",
        r.phone ?? "",
        r.address ?? "",
        r.subscription_status === "active" ? r.subscription_plan ?? "active" : "none",
        r.clean_credits,
        r.completed_jobs,
        Number(r.total_spend || 0).toFixed(2),
        r.unpaid_count,
      ]),
    );
  };

  const hasMore = rows.length < total;

  return (
    <div className="space-y-3">
      <div className="flex items-end justify-between gap-2 pt-1">
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase tracking-wider text-brand">BrightClean · Owner</p>
          <h1 className="text-[26px] font-black leading-tight tracking-tight">Clients</h1>
          <p className="text-sm text-ink-3">
            {loading ? "Loading directory…" : `${total.toLocaleString("en-US")} client${total === 1 ? "" : "s"}`}
          </p>
        </div>
        {rows.length > 0 && (
          <Button variant="secondary" size="sm" onClick={exportCsv} className="shrink-0">
            <Download className="h-4 w-4" /> Export CSV
          </Button>
        )}
      </div>

      <label className="relative block">
        <span className="sr-only">Search clients</span>
        <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-ink-3" />
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search name, email, phone, or address…"
          className="h-11 w-full rounded-2xl border border-line bg-card pl-10 pr-4 text-sm outline-none focus:border-brand"
        />
      </label>

      <div role="group" aria-label="Filter clients" className="flex gap-1.5 overflow-x-auto pb-1 [scrollbar-width:none]">
        {FILTERS.map((f) => {
          const on = filter === f.id;
          return (
            <button
              key={f.id}
              type="button"
              aria-pressed={on}
              onClick={() => setFilter(f.id)}
              className={clsx(
                "h-9 shrink-0 rounded-full border px-3.5 text-xs font-bold transition",
                on ? "border-ink bg-ink text-on-ink" : "border-line bg-card text-ink-2 hover:bg-surface-2",
              )}
            >
              {f.label}
            </button>
          );
        })}
      </div>

      <ErrorNote>{error}</ErrorNote>

      {loading ? (
        <PageLoader />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<Users className="h-10 w-10" />}
          title={debounced || filter !== "all" ? "No clients match" : "No clients yet"}
          body={debounced || filter !== "all" ? "Try clearing your search or choosing another filter." : "Customers appear here as soon as they sign up."}
          action={
            (debounced || filter !== "all") && (
              <Button
                variant="secondary"
                onClick={() => {
                  setSearch("");
                  setFilter("all");
                }}
              >
                Clear filters
              </Button>
            )
          }
        />
      ) : (
        <>
          <ul className="space-y-2">
            {rows.map((c) => (
              <li key={c.id}>
                <button
                  type="button"
                  onClick={() => openCustomer(c.id)}
                  className="flex w-full items-center gap-3 rounded-2xl border border-line/60 bg-card p-3.5 text-left shadow-card transition hover:border-line active:scale-[0.99]"
                >
                  <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-soft text-xs font-extrabold text-brand-dark">
                    {initialsOf(c.full_name) || "?"}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <p className="truncate font-extrabold">{c.full_name || "Customer"}</p>
                      {c.subscription_status === "active" && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-brand-soft px-2 py-0.5 text-[10px] font-bold capitalize text-brand-dark">
                          <Crown className="h-3 w-3" /> {c.subscription_plan ?? "Plan"}
                        </span>
                      )}
                      {c.unpaid_count > 0 && (
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-red-100 px-2 py-0.5 text-[10px] font-bold text-danger">
                          <AlertTriangle className="h-3 w-3" /> Unpaid
                        </span>
                      )}
                      {!c.baseline_job_id && (
                        <span className="rounded-full bg-surface-2 px-2 py-0.5 text-[10px] font-bold text-ink-3">No baseline</span>
                      )}
                    </div>
                    <p className="truncate text-xs text-ink-3">{c.address || c.email || "No address on file"}</p>
                    <p className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-2">
                      <span>
                        <b className="tabular-nums">{money(Number(c.total_spend) || 0)}</b> spent
                      </span>
                      <span>
                        {c.completed_jobs} completed · {c.total_jobs} total
                      </span>
                      {c.clean_credits > 0 && (
                        <span className="font-semibold text-brand-dark">
                          {c.clean_credits} credit{c.clean_credits === 1 ? "" : "s"}
                        </span>
                      )}
                    </p>
                  </div>
                  <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
                </button>
              </li>
            ))}
          </ul>
          {hasMore && (
            <LoadMore
              auto={false}
              loading={loadingMore}
              onMore={() => load(rows.length, true)}
              label={`Load ${Math.min(PAGE_LIMIT, total - rows.length)} more`}
            />
          )}
        </>
      )}

      <Sheet
        open={!!selectedId}
        onClose={() => setSelectedId(null)}
        title={detail?.profile.full_name || "Client details"}
        tall
        wide
      >
        {detailLoading ? (
          <div className="flex justify-center py-10">
            <Spinner />
          </div>
        ) : detailErr ? (
          <ErrorNote>{detailErr}</ErrorNote>
        ) : detail ? (
          <div className="space-y-4">
            {/* Contact actions */}
            <div className="flex flex-wrap gap-2">
              {detail.profile.phone && (
                <a
                  href={`tel:${detail.profile.phone}`}
                  className="inline-flex h-10 items-center gap-1.5 rounded-full border border-line bg-card px-4 text-sm font-bold text-ink hover:bg-surface-2"
                >
                  <Phone className="h-4 w-4 text-brand" /> {formatPhone(detail.profile.phone)}
                </a>
              )}
              {detail.profile.email && (
                <a
                  href={`mailto:${detail.profile.email}`}
                  className="inline-flex h-10 items-center gap-1.5 rounded-full border border-line bg-card px-4 text-sm font-bold text-ink hover:bg-surface-2"
                >
                  <Mail className="h-4 w-4 text-brand" /> {detail.profile.email}
                </a>
              )}
            </div>

            {/* Home & Subscription */}
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="rounded-2xl border border-line p-3.5 text-sm">
                <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-3">
                  <Home className="h-3.5 w-3.5" /> Home profile
                </p>
                <p className="mt-1.5 flex items-start gap-1.5 font-semibold text-ink">
                  <MapPin className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
                  <span>{detail.profile.address || "No saved address"}</span>
                </p>
                <p className="mt-1 text-xs text-ink-3">
                  {[
                    detail.profile.home_sqft ? `${detail.profile.home_sqft.toLocaleString()} sq ft` : null,
                    detail.profile.home_bedrooms != null ? `${detail.profile.home_bedrooms} bd` : null,
                    detail.profile.home_bathrooms != null ? `${detail.profile.home_bathrooms} ba` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ") || "Specs not set"}
                </p>
                {detail.profile.default_entry_notes && (
                  <p className="mt-2 rounded-xl bg-surface-2 px-2.5 py-1.5 text-xs text-ink-2">
                    <b>Default entry:</b> {detail.profile.default_entry_notes}
                  </p>
                )}
              </div>

              <div className="rounded-2xl border border-line p-3.5 text-sm">
                <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-3">
                  <Crown className="h-3.5 w-3.5" /> Plan &amp; payment
                </p>
                <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                  <Pill className={detail.profile.subscription_status === "active" ? "bg-brand-soft! text-brand-dark! capitalize" : undefined}>
                    {detail.profile.subscription_status === "active"
                      ? `${detail.profile.subscription_plan ?? "Active"} plan`
                      : "Pay as you go"}
                  </Pill>
                  <Pill>{detail.profile.clean_credits} deep credit{detail.profile.clean_credits === 1 ? "" : "s"}</Pill>
                </div>
                {detail.profile.subscription_status === "active" && (
                  <p className="mt-1.5 text-xs text-ink-2">
                    {detail.profile.recurring_paused
                      ? "Recurring schedule paused"
                      : detail.profile.visit_weekday != null && detail.profile.visit_window
                        ? `${WEEKDAYS[detail.profile.visit_weekday] ?? "Scheduled"} (${detail.profile.visit_window})`
                        : "Visit day not chosen yet"}
                    {` · ${Number(detail.profile.plan_visits_completed ?? 0) % 12}/12 visits toward next credit`}
                  </p>
                )}
                <p className="mt-1.5 flex items-center gap-1.5 text-xs text-ink-3">
                  <CreditCard className="h-3.5 w-3.5" />
                  {cardLabel(detail.profile.card_brand, detail.profile.card_last4) ?? "No card saved"}
                </p>
              </div>
            </div>

            {/* Adjust credits */}
            <div className="rounded-2xl border border-line p-3.5">
              <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-ink-3">
                <Sparkles className="h-3.5 w-3.5 text-brand" /> Adjust Deep Clean credits
              </p>
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <div className="inline-flex items-center rounded-xl border border-line bg-surface">
                  <button
                    type="button"
                    aria-label="Decrease credit change"
                    disabled={creditBusy || creditDelta <= -10}
                    onClick={() => setCreditDelta((d) => (d - 1 === 0 ? -1 : Math.max(-10, d - 1)))}
                    className="flex h-10 w-10 items-center justify-center text-ink-2 hover:text-ink disabled:opacity-40"
                  >
                    <Minus className="h-4 w-4" />
                  </button>
                  <span className="min-w-10 text-center text-sm font-black tabular-nums">
                    {creditDelta > 0 ? `+${creditDelta}` : creditDelta}
                  </span>
                  <button
                    type="button"
                    aria-label="Increase credit change"
                    disabled={creditBusy || creditDelta >= 10}
                    onClick={() => setCreditDelta((d) => (d + 1 === 0 ? 1 : Math.min(10, d + 1)))}
                    className="flex h-10 w-10 items-center justify-center text-ink-2 hover:text-ink disabled:opacity-40"
                  >
                    <Plus className="h-4 w-4" />
                  </button>
                </div>
                <input
                  type="text"
                  value={creditReason}
                  onChange={(e) => setCreditReason(e.target.value)}
                  maxLength={200}
                  placeholder="Reason (e.g. Loyalty bonus, make-good)"
                  className="h-10 min-w-[180px] flex-1 rounded-xl border border-line bg-card px-3 text-sm outline-none focus:border-brand"
                />
                <Button size="sm" loading={creditBusy} onClick={submitCredits}>
                  Apply
                </Button>
              </div>
              {creditMsg &&
                (creditMsg.ok ? (
                  <p role="status" className="mt-2 flex items-center gap-1.5 text-xs font-semibold text-emerald-700">
                    <CheckCircle2 className="h-4 w-4 shrink-0" /> {creditMsg.text}
                  </p>
                ) : (
                  <p role="alert" className="mt-2 text-xs font-semibold text-danger">
                    {creditMsg.text}
                  </p>
                ))}
            </div>

            {/* Recent jobs */}
            <div>
              <p className="mb-2 text-xs font-bold uppercase tracking-wider text-ink-3">
                Recent cleans ({detail.jobs.length})
              </p>
              {detail.jobs.length === 0 ? (
                <p className="text-sm text-ink-3">No bookings yet.</p>
              ) : (
                <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line">
                  {detail.jobs.map((j) => (
                    <li key={j.id}>
                      <Link
                        href={`/owner/jobs?job=${j.id}`}
                        className="flex items-center justify-between gap-2 bg-card px-3.5 py-2.5 text-sm hover:bg-surface-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-bold">{BOOKING_LABEL[j.booking_type] ?? j.booking_type}</span>
                            <StatusBadge status={j.status} />
                          </div>
                          <p className="mt-0.5 flex items-center gap-1 text-xs text-ink-3">
                            <CalendarClock className="h-3 w-3 shrink-0" /> {windowLabel(j.scheduled_window)}
                            {j.crew_name ? ` · ${j.crew_name}` : ""}
                          </p>
                        </div>
                        <div className="shrink-0 text-right">
                          <p className="font-black tabular-nums">{money(Number(j.estimated_price) || 0)}</p>
                          {(j.balance_status === "failed" || j.deposit_status === "failed") && (
                            <p className="text-[11px] font-bold text-danger">Payment failed</p>
                          )}
                        </div>
                        <ChevronRight className="h-4 w-4 shrink-0 text-ink-3" />
                      </Link>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : null}
      </Sheet>
    </div>
  );
}
