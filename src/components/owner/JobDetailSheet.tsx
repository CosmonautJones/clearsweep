"use client";

import { useCallback, useEffect, useState } from "react";
import clsx from "clsx";
import { CalendarClock, Flag, MapPin, UserRound } from "lucide-react";
import { Sheet } from "@/components/ui/Sheet";
import { ErrorNote, Pill, Spinner, StatusBadge } from "@/components/ui";
import { StagedPhoto } from "@/components/ui/Stage";
import { ManageClean } from "@/components/owner/ManageClean";
import { PaymentHistory } from "@/components/checkout/SimulatedCheckout";
import { supabase } from "@/lib/supabase";
import { useRealtime } from "@/lib/realtime";
import { BOOKING_LABEL, CONDITION_LABEL, duration, errMsg, FLOORING_LABEL, money, TIER_LABEL, windowLabel } from "@/lib/format";
import type { Job, JobPhoto, JobRoom } from "@/lib/types";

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
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!jobId) return;
    const sb = supabase();
    const [r, p] = await Promise.all([
      sb.from("job_rooms").select("*").eq("job_id", jobId).order("sort_order", { ascending: true }),
      sb.from("job_photos").select("*").eq("job_id", jobId).order("created_at", { ascending: true }),
    ]);
    if (r.error) setError(errMsg(r.error));
    else {
      setError(null);
      setRooms((r.data as JobRoom[]) ?? []);
    }
    setPhotos((p.data as JobPhoto[]) ?? []);
  }, [jobId]);

  useEffect(() => {
    setRooms(null);
    setPhotos([]);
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

  return (
    <Sheet open={!!job} onClose={onClose} title={BOOKING_LABEL[job.booking_type] ?? "Job"} tall>
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={job.status} />
          <Pill>{TIER_LABEL[job.service_tier]}</Pill>
          {job.rush && <Pill className="bg-brand-soft! text-brand-dark!">Rush</Pill>}
          {job.plan_id && <Pill>Plan · {job.plan_id}</Pill>}
          {job.credits_redeemed > 0 && <Pill>Credit used</Pill>}
        </div>

        <div className="space-y-1.5 text-sm text-ink-2">
          <p className="flex items-center gap-2">
            <UserRound className="h-4 w-4 text-ink-3" /> <b>{customer ?? "Customer"}</b>
            <span className="text-ink-3">· crew {crew ?? "unassigned"}</span>
          </p>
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

        <ManageClean job={job} customer={customer} crew={crew} onChanged={() => onChanged?.()} />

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
          </div>
        </div>

        <PaymentHistory key={job.id + job.status} jobId={job.id} />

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
                      <StagedPhoto src={r.customer_photo_url} stage="customer" alt={`${r.room_name} customer photo`} />
                      <StagedPhoto src={r.crew_before_photo_url} stage="before" alt={`${r.room_name} before`} />
                      <StagedPhoto src={r.crew_after_photo_url} stage="after" alt={`${r.room_name} after`} />
                    </div>
                    {extra.length > 0 && (
                      <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                        {extra.map((p) => (
                          <div key={p.id}>
                            <StagedPhoto src={p.url} stage={p.stage} alt={p.checkpoint ?? "Detail"} />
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
  );
}

function Cell({ label, value, strong, brand }: { label: string; value: string; strong?: boolean; brand?: boolean }) {
  return (
    <div className="bg-white px-3 py-2">
      <p className="text-[11px] font-semibold text-ink-3">{label}</p>
      <p className={clsx("tabular-nums", strong && "text-base font-black", brand ? "font-black text-brand" : "font-bold")}>{value}</p>
    </div>
  );
}
