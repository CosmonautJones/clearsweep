"use client";

import { MapPin, StickyNote } from "lucide-react";
import { Button, Photo, Pill } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { BOOKING_LABEL, TIER_LABEL, duration, money, windowLabel } from "@/lib/format";
import { areaOf, firstName, payoutOf } from "./crewData";
import { Stat } from "./CrewUI";
import { fmtMiles, type RadarJob } from "./RadarJobCard";

/** Pre-accept job details: every room photo + note, layout notes, and the one-tap Accept. */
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
  return (
    <Sheet
      open={!!job}
      onClose={onClose}
      title={job ? `${firstName(job.customerName)}'s ${TIER_LABEL[job.service_tier]}` : ""}
      footer={
        job && (
          <Button size="lg" full loading={accepting} onClick={onAccept}>
            Accept Job · {money(payoutOf(job))}
          </Button>
        )
      }
    >
      {job && (
        <div className="space-y-4">
          <div>
            <div className="text-4xl font-black tracking-tight text-brand">{money(payoutOf(job))}</div>
            <div className="text-sm text-ink-3">Estimated payout · customer pays {money(job.estimated_price)}</div>
          </div>

          <div className="grid grid-cols-3 gap-2">
            <Stat label="Est. time" value={duration(job.estimated_duration_mins)} />
            <Stat label="Rooms" value={job.rooms.length} />
            <Stat label="Distance" value={fmtMiles(job.distance)} />
          </div>

          <div className="space-y-1.5 text-sm">
            <div className="flex flex-wrap gap-1.5">
              <Pill className="bg-brand-soft text-brand-dark">{TIER_LABEL[job.service_tier]}</Pill>
              <Pill>{BOOKING_LABEL[job.booking_type]}</Pill>
            </div>
            <p className="font-semibold">{windowLabel(job.scheduled_window, job.scheduled_end)}</p>
            <p className="flex items-center gap-1 text-ink-3">
              <MapPin className="h-4 w-4" /> {areaOf(job.address)} · exact address shown after you accept
            </p>
          </div>

          {job.layout_notes && (
            <div className="flex gap-2 rounded-xl bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
              <StickyNote className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                <span className="font-semibold">Layout notes: </span>
                {job.layout_notes}
              </p>
            </div>
          )}

          <div>
            <h3 className="mb-2 text-[13px] font-bold uppercase tracking-wider text-ink-3">
              Customer&apos;s room photos
            </h3>
            <div className="space-y-3">
              {job.rooms.map((r, i) => (
                <div key={r.id} className="rounded-2xl border border-line p-2.5">
                  <Photo src={r.customer_photo_url} alt={r.room_name} label={`${i + 1}. ${r.room_name}`} />
                  {r.customer_note ? (
                    <p className="mt-2 px-1 text-sm text-ink-2">“{r.customer_note}”</p>
                  ) : (
                    <p className="mt-2 px-1 text-sm text-ink-3">No notes for this room.</p>
                  )}
                </div>
              ))}
              {!job.rooms.length && <p className="text-sm text-ink-3">No rooms listed.</p>}
            </div>
          </div>
        </div>
      )}
    </Sheet>
  );
}
