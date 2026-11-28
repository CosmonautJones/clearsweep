import type { Job } from "./types";
import { TIER_LABEL } from "./format";

type Appointment = Pick<Job, "id" | "service_tier" | "scheduled_window" | "scheduled_end" | "address" | "updated_at">;
const stamp = (iso: string) => new Date(iso).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const escapeText = (s: string) => s.replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n").replace(/[,;]/g, "\\$&");

// Calendar lines fold at 75 UTF-8 octets, including the continuation space.
function fold(line: string) {
  const encoder = new TextEncoder();
  let out = "", bytes = 0;
  for (const char of line) {
    const size = encoder.encode(char).length;
    if (bytes + size > 75) { out += "\r\n "; bytes = 1; }
    out += char;
    bytes += size;
  }
  return out;
}

export function appointmentCalendar(job: Appointment) {
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//BrightClean//ClearSweep//EN", "BEGIN:VEVENT",
    `UID:${job.id}@clearsweep`, `DTSTAMP:${stamp(job.updated_at)}`, `DTSTART:${stamp(job.scheduled_window)}`,
    ...(job.scheduled_end ? [`DTEND:${stamp(job.scheduled_end)}`] : []),
    `SUMMARY:${escapeText("BrightClean · " + TIER_LABEL[job.service_tier])}`,
    `LOCATION:${escapeText(job.address)}`, "DESCRIPTION:Crew arrival window. View updates in ClearSweep.",
    "END:VEVENT", "END:VCALENDAR", "",
  ].map(fold).join("\r\n");
}
