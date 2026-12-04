// Pure rules for the phase 2 operations UI (dispatch, rescheduling, no-shows, recurring visits).
// No React and no Supabase in here, so every rule is unit-tested in ops.test.ts.
import { TZDate } from "@date-fns/tz";
import { serviceDayOf } from "./monthGrid";
import { SERVICE_ZONE, TIME_WINDOWS, dayKey, firstOpenWindow, windowAvailable, type WindowKey } from "./schedule";
import type { Job, JobStatus, PlanId } from "./types";

// ---------- Error mapping ----------
export const SETTING_UP = "This feature is being set up";
export const GENERIC_ERROR = "Something went wrong — try again";
/** `reschedule_job` raises this when a customer is inside the no-changes window. */
const TOO_CLOSE = /too close to the start/i;

type Err = { code?: unknown; message?: unknown };
const asErr = (e: unknown): Err => (e && typeof e === "object" ? (e as Err) : {});

/** True when the call failed only because the migration that adds the function / table hasn't run yet. */
export function isNotSetUp(error: unknown): boolean {
  const { code, message } = asErr(error);
  return (
    code === "PGRST202" || // function not in the schema cache
    code === "PGRST205" || // table not in the schema cache
    code === "42883" || // undefined_function
    code === "42P01" || // undefined_table
    /could not find the (function|table)/i.test(String(message ?? ""))
  );
}

/** Our own refusals: a plain `raise exception` (P0001) or one with an app code (`CS001`…, e.g. CS012 "cleaner is busy then"). */
const isOurs = (code: unknown) => code === "P0001" || (typeof code === "string" && /^CS\d{3}$/.test(code));

/**
 * What to show when an operations RPC fails: our own SQL messages (P0001 and the CS0xx codes) are
 * written for people and pass through verbatim, a missing function says the feature is on its way,
 * anything else is generic.
 */
export function opsErrorMessage(error: unknown): string {
  if (isNotSetUp(error)) return SETTING_UP;
  const { code, message } = asErr(error);
  if (isOurs(code) && typeof message === "string" && message.trim()) return message;
  return GENERIC_ERROR;
}

/** The server refused a customer's reschedule because the clean is too soon: offer chat instead. */
export function isTooCloseError(error: unknown): boolean {
  const { code, message } = asErr(error);
  return code === "P0001" && TOO_CLOSE.test(String(message ?? ""));
}

// ---------- Which actions exist for a job ----------
const BEFORE_START: JobStatus[] = ["open", "accepted"];
const FINISHED: JobStatus[] = ["completed", "cancelled"];

export interface OwnerActions {
  /** Assign a cleaner to an unassigned job. */
  assign: boolean;
  /** Swap the assigned cleaner for another. */
  reassign: boolean;
  /** Send the job back to the open list. */
  unassign: boolean;
  reschedule: boolean;
  cancel: boolean;
  crewNoShow: boolean;
  customerNoShow: boolean;
  /** At least one action besides the private note. */
  any: boolean;
}

export function ownerActions(job: Pick<Job, "status" | "crew_id">): OwnerActions {
  const early = BEFORE_START.includes(job.status);
  const a = {
    assign: early && !job.crew_id,
    reassign: early && !!job.crew_id,
    unassign: early && !!job.crew_id,
    reschedule: early,
    cancel: !FINISHED.includes(job.status),
    crewNoShow: job.status === "accepted",
    customerNoShow: job.status === "accepted" || job.status === "in_progress",
  };
  return { ...a, any: Object.values(a).some(Boolean) };
}

/** A cleaner may hand a job back only before it starts, and only their own. */
export function canHandBack(job: Pick<Job, "status" | "crew_id">, uid: string | null | undefined): boolean {
  return !!uid && job.status === "accepted" && job.crew_id === uid;
}

/** Customers (and the owner) can move a clean until it starts. The server still checks how close it is. */
export function canChangeTime(job: Pick<Job, "status">): boolean {
  return BEFORE_START.includes(job.status);
}

// ---------- Rescheduling: day + window math ----------
/** Which arrival window a timestamp starts in (America/Detroit), or null when it isn't one of ours. */
export function windowKeyOf(iso: string | null | undefined): WindowKey | null {
  if (!iso) return null;
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return null;
  const local = new TZDate(t, SERVICE_ZONE);
  if (local.getMinutes() !== 0) return null;
  return TIME_WINDOWS.find((w) => w.start === local.getHours())?.key ?? null;
}

export interface Slot {
  day: Date | null;
  win: WindowKey | null;
}

/**
 * Where the reschedule picker starts: on the job's current slot when it's still bookable (so the
 * person sees what they're changing from), otherwise on nothing. A time nobody chose must never
 * be one tap away from being saved. With `latest` (the booking horizon) a slot beyond the day strip
 * counts too: the month calendar can reach it.
 */
export function initialSlot(job: Pick<Job, "scheduled_window">, days: Date[], now = new Date(), latest?: Date | null): Slot {
  const key = windowKeyOf(job.scheduled_window);
  const when = new Date(job.scheduled_window);
  const current = days.find((d) => dayKey(d) === dayKey(when)) ?? (latest && key ? serviceDayOf(when) : undefined);
  const win = TIME_WINDOWS.find((w) => w.key === key);
  if (current && win && windowAvailable(current, win, now, latest)) return { day: current, win: win.key };
  return { day: null, win: null };
}

/** True when the picked slot is exactly the slot the job already has (nothing to save). */
export function isSameSlot(job: Pick<Job, "scheduled_window">, slot: Slot): boolean {
  if (!slot.day || !slot.win) return false;
  return dayKey(slot.day) === dayKey(new Date(job.scheduled_window)) && windowKeyOf(job.scheduled_window) === slot.win;
}

/** Keep the chosen window when moving to another day if it's still open there, else the day's first open one. */
export function windowForDay(day: Date, current: WindowKey | null, now = new Date(), latest?: Date | null): WindowKey | null {
  const w = TIME_WINDOWS.find((x) => x.key === current);
  return w && windowAvailable(day, w, now, latest) ? w.key : firstOpenWindow(day, now, latest);
}

// ---------- Recurring visits ----------
export const WEEKDAYS = [
  { id: 0, short: "Sun", long: "Sunday" },
  { id: 1, short: "Mon", long: "Monday" },
  { id: 2, short: "Tue", long: "Tuesday" },
  { id: 3, short: "Wed", long: "Wednesday" },
  { id: 4, short: "Thu", long: "Thursday" },
  { id: 5, short: "Fri", long: "Friday" },
  { id: 6, short: "Sat", long: "Saturday" },
] as const;

/** Chip labels for the visit preference (short, no AM/PM: the row label carries the meaning). */
export const VISIT_WINDOWS: { key: WindowKey; label: string; hours: string; plural: string }[] = [
  { key: "morning", label: "Morning", hours: "8–11", plural: "mornings" },
  { key: "midday", label: "Midday", hours: "11–2", plural: "middays" },
  { key: "afternoon", label: "Afternoon", hours: "2–5", plural: "afternoons" },
  { key: "evening", label: "Evening", hours: "5–8", plural: "evenings" },
];

export const isWindowKey = (v: unknown): v is WindowKey => VISIT_WINDOWS.some((w) => w.key === v);
export const isWeekday = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 6;

const PLAN_CADENCE_DAYS: Record<PlanId, number> = { essential: 28, plus: 14, premium: 7 };

/** Days between visits: the plan row's `cadence_days` when the database has it, else the contract's defaults. */
export function cadenceDays(planId: PlanId | null | undefined, fromPlan?: number | null): number | null {
  const n = Number(fromPlan);
  if (Number.isFinite(n) && n > 0) return n;
  return planId ? (PLAN_CADENCE_DAYS[planId] ?? null) : null;
}

/** 7 → "every week", 14 → "every 2 weeks", 10 → "every 10 days". */
export function cadenceWords(days: number | null | undefined): string {
  if (!days || days <= 0) return "on your plan's schedule";
  if (days === 1) return "every day";
  if (days === 7) return "every week";
  if (days % 7 === 0) return `every ${days / 7} weeks`;
  return `every ${days} days`;
}

/** "Every 2 weeks on Tuesday mornings (8–11 AM)", or the prompt to choose when nothing is saved yet. */
export function visitSummary(days: number | null, weekday: number | null | undefined, win: string | null | undefined): string {
  const cadence = cadenceWords(days);
  const Cadence = cadence.charAt(0).toUpperCase() + cadence.slice(1);
  if (!isWeekday(weekday) || !isWindowKey(win)) return `${Cadence} — pick a day and time`;
  const w = VISIT_WINDOWS.find((x) => x.key === win)!;
  const range = TIME_WINDOWS.find((x) => x.key === win)!.range;
  return `${Cadence} on ${WEEKDAYS[weekday].long} ${w.plural} (${range})`;
}

/** The next maintenance visit still ahead of us (earliest first), if one is on the calendar. */
export function nextVisit<T extends Pick<Job, "booking_type" | "status" | "scheduled_window">>(jobs: T[], now = new Date()): T | null {
  return (
    jobs
      .filter(
        (j) =>
          j.booking_type === "subscription_maintenance" &&
          j.status !== "cancelled" &&
          j.status !== "completed" &&
          new Date(j.scheduled_window).getTime() > now.getTime(),
      )
      .sort((a, b) => new Date(a.scheduled_window).getTime() - new Date(b.scheduled_window).getTime())[0] ?? null
  );
}

/** Result line for "Schedule recurring visits now". */
export function recurringResult(count: unknown): string {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  if (n === 0) return "No visits are due in the next 14 days.";
  return `${n} visit${n === 1 ? "" : "s"} scheduled`;
}

/** "2 active jobs" / "No active jobs" for the assign picker. */
export function activeJobsLabel(count: unknown): string {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  return n === 0 ? "No active jobs" : `${n} active job${n === 1 ? "" : "s"}`;
}

export const NOTE_MAX = 2000;
