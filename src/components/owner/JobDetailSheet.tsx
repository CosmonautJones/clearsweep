"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { CalendarClock, Flag, KeyRound, Mail, MapPin, Phone, Star, UserRound } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
import { Button, ErrorNote, Pill, Spinner, StatusBadge } from "@/components/ui";
import { PhotoLightbox, type LightboxItem } from "@/components/ui/Lightbox";
import { StagedPhoto } from "@/components/ui/Stage";
import { ManageClean } from "@/components/owner/ManageClean";
import { PaymentHistory } from "@/components/checkout/Receipt";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { formatPhone } from "@/lib/authLogic";
import { BOOKING_LABEL, CONDITION_LABEL, duration, errMsg, FLOORING_LABEL, money, TIER_LABEL, windowLabel } from "@/lib/format";
import { isNotSetUp } from "@/lib/ops";
import type { Job, JobPhoto, JobRoom } from "@/lib/types";

interface OwnerJobEnrichment {
  customer_email: string | null;
  customer_phone: string | null;
  access_notes: string | null;
  scope_adjustments: {
    id: string;
    proposed_price: number;
    proposed_duration_mins: number | null;
    reason: string;
    status: "pending" | "approved" | "rejected";
    created_at: string;
  }[];
  review: { rating: number; comment: string | null; created_at: string } | null;
  message_count: number;
}

/** Owner: job detail with the dispatch / reschedule / cancel controls, money split, rooms, checkpoints and every photo. */
export function JobDetailSheet({
  job,
  customer,
  crew,
  onClose,
  onChanged,
}: {
  job: Job | null;
  customer?: string;
  crew?: string;
  onClose: () => void;
  /** An owner action changed the job: refetch the list (realtime usually gets there first). */
  onChanged?: () => void;
}) {
  const jobId = job?.id ?? "";
  const [rooms, setRooms] = useState<JobRoom[] | null>(null);
  const [photos, setPhotos] = useState<JobPhoto[]>([]);
  const [detail, setDetail] = useState<OwnerJobEnrichment | null>(null);
  const [withdrawing, setWithdrawing] = useState<string | null>(null);
  const [lightbox, setLightbox] = useState<{ items: LightboxItem[]; index: number } | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!jobId) return;
    const sb = supabase();
    const [r, p, d] = await Promise.all([
      sb.from("job_rooms").select("*").eq("job_id", jobId).order("sort_order", { ascending: true }),
      sb.from("job_photos").select("*").eq("job_id", jobId).order("created_at", { ascending: true }),
      sb.rpc("owner_job_detail", { p_job_id: jobId }),
    ]);
    if (r.error) setError(errMsg(r.error));
    else {
      setError(null);
      setRooms((r.data as JobRoom[]) ?? []);
    }
    setPhotos((p.data as JobPhoto[]) ?? []);
    if (!d.error && d.data && typeof d.data === "object") {
      setDetail(d.data as OwnerJobEnrichment);
    } else if (d.error && !isNotSetUp(d.error)) {
      setDetail(null);
    }
  }, [jobId]);

  useEffect(() => {
    setRooms(null);
    setPhotos([]);
    setDetail(null);
    load();
  }, [load]);

  useRealtime(
    jobId
      ? [
          { table: "job_rooms", filter: `job_id=eq.${jobId}` },
          { table: "job_photos", filter: `job_id=eq.${jobId}` },
        ]
      : [],
    () => load(),
    [jobId, load],
  );

  if (!job) return null;
  const take = Math.round((job.estimated_price - job.crew_payout) * 100) / 100;

  const withdrawScope = async (adjId: string) => {
    setWithdrawing(adjId);
    const { error: e } = await supabase().rpc("withdraw_scope_adjustment", { p_adjustment_id: adjId });
    setWithdrawing(null);
    if (e) setError(errMsg(e));
    else {
      void load();
      onChanged?.();
    }
  };

  const openRoomLightbox = (room: JobRoom, extra: JobPhoto[], clickedUrl: string | null | undefined) => {
    if (!clickedUrl) return;
    const items: LightboxItem[] = [
      ...(room.customer_photo_url ? [{ src: room.customer_photo_url, alt: `${room.room_name} customer photo`, stage: "customer" as const, caption: `${room.room_name} · Customer` }] : []),
      ...(room.crew_before_photo_url ? [{ src: room.crew_before_photo_url, alt: `${room.room_name} before`, stage: "before" as const, caption: `${room.room_name} · Before` }] : []),
      ...(room.crew_after_photo_url ? [{ src: room.crew_after_photo_url, alt: `${room.room_name} after`, stage: "after" as const, caption: `${room.room_name} · After` }] : []),
      ...extra.map((p) => ({ src: p.url, alt: `${room.room_name} ${p.checkpoint ?? p.stage}`, stage: p.stage, caption: `${room.room_name} · ${p.checkpoint ?? p.stage}` })),
    ];
    const index = Math.max(0, items.findIndex((i) => i.src === clickedUrl));
    if (items.length > 0) setLightbox({ items, index });
  };

  return (
    <>
    <Sheet open={!!job} onClose={onClose} title={BOOKING_LABEL[job.booking_type] ?? "Job"} tall wide>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={job.status} />
          <Pill>{TIER_LABEL[job.service_tier]}</Pill>
          {job.rush && <Pill className="bg-brand-soft! text-brand-dark!">Rush</Pill>}
          {job.plan_id && <Pill>Plan · {job.plan_id}</Pill>}
          {job.credits_redeemed > 0 && <Pill>Credit used</Pill>}
        </div>

        <div className="space-y-1.5 text-sm text-ink-2">
          <p className="flex flex-wrap items-center gap-2">
            <UserRound className="h-4 w-4 text-ink-3" /> <b>{customer ?? "Customer"}</b>
            <span className="text-ink-3">· crew {crew ?? "unassigned"}</span>
          </p>
          {(detail?.customer_phone || detail?.customer_email) && (
            <div className="flex flex-wrap gap-2 pt-0.5">
              {detail.customer_phone && (
                <a
                  href={`tel:${detail.customer_phone}`}
                  className="inline-flex h-8 items-center gap-1 rounded-full border border-line bg-surface px-3 text-xs font-bold text-ink hover:bg-surface-2"
                >
                  <Phone className="h-3.5 w-3.5 text-brand" /> {formatPhone(detail.customer_phone)}
                </a>
              )}
              {detail.customer_email && (
                <a
                  href={`mailto:${detail.customer_email}`}
                  className="inline-flex h-8 items-center gap-1 rounded-full border border-line bg-surface px-3 text-xs font-bold text-ink hover:bg-surface-2"
                >
                  <Mail className="h-3.5 w-3.5 text-brand" /> {detail.customer_email}
                </a>
              )}
            </div>
          )}
          <p className="flex items-center gap-2">
            <MapPin className="h-4 w-4 text-ink-3" /> {job.address}
            {job.distance_miles != null && <span className="text-ink-3">· {job.distance_miles} mi</span>}
          </p>
          <p className="flex items-center gap-2">
            <CalendarClock className="h-4 w-4 text-ink-3" /> {windowLabel(job.scheduled_window, job.scheduled_end)} ·{" "}
            {duration(job.estimated_duration_mins)}
          </p>
          <p className="text-xs text-ink-3">
            {[
              job.sqft ? `${job.sqft.toLocaleString()} sq ft` : null,
              job.bedrooms != null ? `${job.bedrooms} bd` : null,
              job.bathrooms != null ? `${job.bathrooms} ba` : null,
              job.condition ? CONDITION_LABEL[job.condition] : null,
              job.flooring.length ? job.flooring.map((f) => FLOORING_LABEL[f]).join(", ") : null,
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          {job.cancel_reason && <p className="text-xs text-ink-3">Cancelled: “{job.cancel_reason}”</p>}
        </div>

        <ManageClean job={job} customer={customer} crew={crew} messageCount={detail?.message_count} onChanged={() => { void load(); onChanged?.(); }} />

        {detail?.review && (
          <div className="rounded-2xl border border-line bg-surface p-3 text-sm">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-0.5 font-extrabold">
                <Star className="h-4 w-4 fill-amber-400 text-amber-400" aria-hidden /> {detail.review.rating}/5
              </span>
              <span className="text-xs text-ink-3">Customer rating</span>
            </div>
            {detail.review.comment && <p className="mt-1 text-ink-2">“{detail.review.comment}”</p>}
          </div>
        )}

        {detail?.scope_adjustments && detail.scope_adjustments.length > 0 && (
          <div className="rounded-2xl border border-line p-3">
            <p className="text-xs font-bold uppercase tracking-wider text-ink-3">Scope adjustments</p>
            <ul className="mt-2 space-y-2 text-sm">
              {detail.scope_adjustments.map((s) => (
                <li key={s.id} className="flex items-start justify-between gap-2 rounded-xl bg-surface-2 p-2.5">
                  <div className="min-w-0 flex-1">
                    <p className="font-bold">
                      Proposed {money(Number(s.proposed_price) || 0)}
                      <span className="ml-2 rounded-full bg-card px-2 py-0.5 text-[10px] font-bold uppercase text-ink-2">{s.status}</span>
                    </p>
                    <p className="mt-0.5 text-xs text-ink-2">{s.reason}</p>
                  </div>
                  {s.status === "pending" && (
                    <Button size="sm" variant="secondary" loading={withdrawing === s.id} onClick={() => withdrawScope(s.id)}>
                      Withdraw
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}

        {/* Money split */}
        <div className="overflow-hidden rounded-2xl border border-line">
          {job.quote?.lines?.length ? (
            <ul className="divide-y divide-line">
              {job.quote.lines.map((l, i) => (
                <li key={i} className={clsx("flex justify-between gap-3 px-3 py-2 text-sm", l.muted && "text-ink-3")}>
                  <span className="min-w-0">{l.label}</span>
                  <span className="shrink-0 whitespace-nowrap tabular-nums">{Number(l.amount) < 0 ? `−${money(-Number(l.amount))}` : money(Number(l.amount))}</span>
                </li>
              ))}
            </ul>
          ) : null}
          <div className="grid grid-cols-2 gap-px bg-line text-sm">
            <Cell label="Total" value={money(job.estimated_price)} strong />
            <Cell label="Deposit" value={money(job.deposit_amount)} />
            <Cell label="Crew payout" value={money(job.crew_payout)} />
            <Cell label="Business take" value={money(take)} brand />
            <Cell label="Travel fee" value={job.travel_fee > 0 ? `${money(job.travel_fee)} (${money(job.travel_fee_cleaner)} crew)` : "—"} />
            <Cell label="Rush fee" value={job.rush_fee > 0 ? money(job.rush_fee) : "—"} />
            {Number(job.tip_amount || 0) > 0 && <Cell label="Tip (100% crew)" value={money(Number(job.tip_amount))} />}
          </div>
        </div>

        <PaymentHistory key={job.id + job.status} jobId={job.id} />

        {detail?.access_notes && (
          <p className="flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2 text-sm text-ink-2">
            <KeyRound className="mt-0.5 h-4 w-4 shrink-0 text-ink-3" />
            <span>
              <b>Entry notes:</b> {detail.access_notes}
            </span>
          </p>
        )}

        {job.layout_notes && (
          <p className="rounded-xl bg-surface-2 px-3 py-2 text-sm text-ink-2">
            <b>Layout notes:</b> {job.layout_notes}
          </p>
        )}

        {/* Rooms */}
        <div>
          <p className="mb-2 text-[13px] font-bold uppercase tracking-wider text-ink-3">Rooms</p>
          <ErrorNote>{error}</ErrorNote>
          {!rooms ? (
            <div className="flex justify-center py-6">
              <Spinner />
            </div>
          ) : rooms.length === 0 ? (
            <p className="text-sm text-ink-3">No rooms on this job.</p>
          ) : (
            <ul className="space-y-3">
              {rooms.map((r) => {
                const extra = photos.filter((p) => p.room_id === r.id);
                const done = (r.checkpoints ?? []).filter((c) => c.done).length;
                return (
                  <li key={r.id} className={clsx("rounded-2xl border p-3", r.flagged ? "border-orange-400 bg-orange-50/40" : "border-line")}>
                    <div className="flex items-center gap-2">
                      <p className="min-w-0 flex-1 truncate font-bold">{r.room_name}</p>
                      {r.checkpoints?.length > 0 && (
                        <span className="text-xs font-semibold text-ink-3">
                          {done}/{r.checkpoints.length} checks
                        </span>
                      )}
                      {r.is_completed && <Pill className="bg-emerald-100! text-emerald-800!">Done</Pill>}
                    </div>
                    {r.customer_note && <p className="mt-1 text-xs text-ink-3">“{r.customer_note}”</p>}
                    {r.flagged && (
                      <p className="mt-1 flex items-center gap-1 text-xs font-semibold text-orange-800">
                        <Flag className="h-3.5 w-3.5" /> Touch-up: {r.flag_note || "flagged"}
                      </p>
                    )}
                    <div className="mt-2 grid grid-cols-3 gap-1.5">
                      <StagedPhoto src={r.customer_photo_url} stage="customer" alt={`${r.room_name} customer photo`} onClick={() => openRoomLightbox(r, extra, r.customer_photo_url)} />
                      <StagedPhoto src={r.crew_before_photo_url} stage="before" alt={`${r.room_name} before`} onClick={() => openRoomLightbox(r, extra, r.crew_before_photo_url)} />
                      <StagedPhoto src={r.crew_after_photo_url} stage="after" alt={`${r.room_name} after`} onClick={() => openRoomLightbox(r, extra, r.crew_after_photo_url)} />
                    </div>
                    {extra.length > 0 && (
                      <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                        {extra.map((p) => (
                          <div key={p.id}>
                            <StagedPhoto src={p.url} stage={p.stage} alt={p.checkpoint ?? "Detail"} onClick={() => openRoomLightbox(r, extra, p.url)} />
                            {p.checkpoint && <p className="mt-0.5 truncate text-[10px] text-ink-3">{p.checkpoint}</p>}
                          </div>
                        ))}
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </Sheet>
    <PhotoLightbox
      items={lightbox?.items ?? []}
      index={lightbox ? lightbox.index : null}
      onChange={(next) => setLightbox((prev) => (prev ? { ...prev, index: next } : prev))}
      onClose={() => setLightbox(null)}
    />
    </>
  );
}

function Cell({ label, value, strong, brand }: { label: string; value: string; strong?: boolean; brand?: boolean }) {
  return (
    <div className="bg-card px-3 py-2">
      <p className="text-[11px] font-semibold text-ink-3">{label}</p>
      <p className={clsx("tabular-nums", strong && "text-base font-black", brand ? "font-black text-brand" : "font-bold")}>{value}</p>
    </div>
  );
}
