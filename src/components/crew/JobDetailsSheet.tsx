"use client";

import { useEffect, useState } from "react";
import { CalendarClock, CheckSquare, Layers, MapPin, StickyNote } from "lucide-react";
import { Button } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { StagedPhoto } from "@/components/ui/Stage";
import { CONDITION_LABEL, FLOORING_LABEL, TIER_LABEL, money, windowLabel } from "@/lib/format";
import type { JobPhoto } from "@/lib/types";
import { areaOf, bedBath, cleanShareOf, fetchPhotosByRoom, firstName, payoutOf, sqftLabel, travelShareOf } from "./crewData";
import { Stat } from "./CrewUI";
import { DepositBadge, OfferBadges, fmtMiles, type RadarJob } from "./RadarJobCard";

/** Pre-accept job details: payout split, home facts, every room (photo, note, checklist, guided shots) and Accept. */
export function JobDetailsSheet({
  job,
  onClose,
  onAccept,
  accepting,
}: {
  job: RadarJob | null;
  onClose: () => void;
  onAccept: () => void;
  accepting: boolean;
}) {
  const jobId = job?.id;
  const [shots, setShots] = useState<Record<string, JobPhoto[]>>({});
  useEffect(() => {
    if (!jobId) return;
    let alive = true;
    setShots({});
    // Optional: guided customer shots. Ignore failures (RLS / network) — the overview photos are enough.
    fetchPhotosByRoom(jobId)
      .then((m) => alive && setShots(m))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [jobId]);

  const travel = job ? travelShareOf(job) : 0;

  return (
    <Sheet
      open={!!job}
      onClose={onClose}
      title={job ? `${firstName(job.customerName)}'s ${TIER_LABEL[job.service_tier]}` : ""}
      footer={
        job && (
          <Button size="lg" full loading={accepting} onClick={onAccept} className="shadow-lg shadow-brand/25">
            Accept · {money(payoutOf(job))}
          </Button>
        )
      }
    >
      {job && (
        <div className="space-y-4 pb-2">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[42px] font-black leading-none tracking-tight text-brand tabular-nums">{money(payoutOf(job))}</span>
              <DepositBadge job={job} />
            </div>
            <div className="mt-1.5 text-sm text-ink-3">
              {money(cleanShareOf(job))} cleaning{travel > 0 ? ` + ${money(travel)} travel` : ""}
              {job.estimated_price > 0 ? ` · customer pays ${money(job.estimated_price)}` : ""}
            </div>
          </div>

          <OfferBadges job={job} />

          <div className="grid grid-cols-3 gap-2">
            <Stat
              label="Labor"
              value={
                job.labor_hours != null
                  ? `${job.labor_hours} h`
                  : job.estimated_duration_mins
                    ? `${Math.round((job.estimated_duration_mins / 60) * 2) / 2} h`
                    : "—"
              }
            />
            <Stat label="Size" value={job.sqft ? job.sqft.toLocaleString("en-US") : "—"} />
            <Stat label="Distance" value={fmtMiles(job.distance)} />
          </div>

          <div className="space-y-1.5 text-sm">
            <p className="flex items-center gap-1.5 font-semibold">
              <CalendarClock className="h-4 w-4 text-ink-3" /> {windowLabel(job.scheduled_window, job.scheduled_end)}
            </p>
            <p className="flex items-center gap-1.5 text-ink-3">
              <MapPin className="h-4 w-4" /> {areaOf(job.address)} · exact address after you accept
            </p>
            <p className="flex items-center gap-1.5 text-ink-2">
              <Layers className="h-4 w-4 text-ink-3" />
              {[sqftLabel(job.sqft), bedBath(job), job.condition && `${CONDITION_LABEL[job.condition]} condition`].filter(Boolean).join(" · ") ||
                "Home details not provided"}
            </p>
            {job.flooring.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {job.flooring.map((f) => (
                  <span key={f} className="rounded-full bg-surface-2 px-2.5 py-0.5 text-xs font-semibold text-ink-2">
                    {FLOORING_LABEL[f] ?? f}
                  </span>
                ))}
              </div>
            )}
          </div>

          {job.layout_notes && (
            <div className="flex gap-2 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
              <StickyNote className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                <span className="font-semibold">Access & layout: </span>
                {job.layout_notes}
              </p>
            </div>
          )}

          <div>
            <h3 className="mb-2 text-[13px] font-bold uppercase tracking-wider text-ink-3">
              Rooms ({job.rooms.length})
            </h3>
            <div className="space-y-3">
              {job.rooms.map((r, i) => {
                const guided = (shots[r.id] ?? []).filter((p) => p.stage === "customer");
                return (
                  <div key={r.id} className="rounded-2xl border border-line p-2.5">
                    <div className="mb-2 px-1 font-bold">
                      {i + 1}. {r.room_name}
                    </div>
                    {r.customer_photo_url ? (
                      <StagedPhoto src={r.customer_photo_url} stage="customer" alt={r.room_name} />
                    ) : job.address_redacted ? (
                      <p className="rounded-xl bg-surface-2 px-3 py-2 text-xs text-ink-3">
                        Room photos &amp; customer notes unlock once you accept this clean.
                      </p>
                    ) : (
                      <StagedPhoto src={r.customer_photo_url} stage="customer" alt={r.room_name} />
                    )}
                    {!job.address_redacted && (
                      <p className={`mt-2 px-1 text-sm ${r.customer_note ? "text-ink-2" : "text-ink-3"}`}>
                        {r.customer_note ? `“${r.customer_note}”` : "No notes for this room."}
                      </p>
                    )}
                    {guided.length > 0 && (
                      <div className="mt-2 flex gap-2 overflow-x-auto px-1 pb-1 [scrollbar-width:none]">
                        {guided.map((p) => (
                          <div key={p.id} className="w-24 shrink-0">
                            <StagedPhoto src={p.url} stage="customer" alt={p.checkpoint ?? r.room_name} className="rounded-lg" />
                            <div className="mt-0.5 truncate text-[10px] font-semibold text-ink-3">{p.checkpoint ?? "Detail"}</div>
                          </div>
                        ))}
                      </div>
                    )}
                    {r.checkpoints.length > 0 && (
                      <ul className="mt-2 space-y-1 px-1">
                        {r.checkpoints.map((c) => (
                          <li key={c.label} className="flex items-center gap-1.5 text-xs text-ink-2">
                            <CheckSquare className="h-3.5 w-3.5 shrink-0 text-ink-3" /> {c.label}
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                );
              })}
              {!job.rooms.length && <p className="text-sm text-ink-3">No rooms listed.</p>}
            </div>
          </div>
        </div>
      )}
    </Sheet>
  );
}
