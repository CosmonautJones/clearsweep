import { describe, expect, it } from "vitest";
import {
  GENERIC_ERROR,
  SETTING_UP,
  activeJobsLabel,
  cadenceDays,
  cadenceWords,
  canChangeTime,
  canHandBack,
  initialSlot,
  isNotSetUp,
  isSameSlot,
  isTooCloseError,
  nextVisit,
  opsErrorMessage,
  ownerActions,
  recurringResult,
  visitSummary,
  windowForDay,
  windowKeyOf,
} from "./ops";
import { dayKey, nextDays, windowISO } from "./schedule";
import type { JobStatus } from "./types";

const ALL: JobStatus[] = ["open", "accepted", "in_progress", "scope_adjustment_pending", "pending_review", "touch_up", "completed", "cancelled"];

describe("error mapping", () => {
  it("passes our own SQL messages through verbatim", () => {
    expect(opsErrorMessage({ code: "P0001", message: "Choose an active crew member" })).toBe("Choose an active crew member");
  });
  it("passes refusals with an app code through too (0.8.1: CS012 busy cleaner, CS013 early no-show)", () => {
    const msg = "This cleaner already has a clean in this arrival window. Reassign that clean first, or choose another cleaner.";
    expect(opsErrorMessage({ code: "CS012", message: msg, details: "aaaaaaaa-0000-4000-8000-000000000003" })).toBe(msg);
    expect(opsErrorMessage({ code: "CS013", message: "" })).toBe(GENERIC_ERROR);
    expect(opsErrorMessage({ code: "CS12", message: "not ours" })).toBe(GENERIC_ERROR);
  });
  it("says the feature is being set up when the function or table is missing", () => {
    for (const e of [
      { code: "PGRST202", message: "Could not find the function public.assign_job(p_crew_id, p_job_id) in the schema cache" },
      { code: "42883", message: "function does not exist" },
      { code: "PGRST205", message: "Could not find the table 'public.job_owner_notes' in the schema cache" },
      { code: "42P01", message: 'relation "job_owner_notes" does not exist' },
    ]) {
      expect(isNotSetUp(e)).toBe(true);
      expect(opsErrorMessage(e)).toBe(SETTING_UP);
    }
  });
  it("never leaks database internals", () => {
    expect(opsErrorMessage({ code: "23505", message: "duplicate key value violates unique constraint" })).toBe(GENERIC_ERROR);
    expect(opsErrorMessage({ code: "42501", message: "permission denied for function assign_job" })).toBe(GENERIC_ERROR);
    expect(opsErrorMessage(new TypeError("Failed to fetch"))).toBe(GENERIC_ERROR);
    expect(opsErrorMessage(null)).toBe(GENERIC_ERROR);
    expect(opsErrorMessage({ code: "P0001", message: "  " })).toBe(GENERIC_ERROR);
  });
  it("recognises the too-close refusal only as a P0001", () => {
    const msg = "Too close to the start to change online — message us instead";
    expect(isTooCloseError({ code: "P0001", message: msg })).toBe(true);
    expect(isTooCloseError({ code: "XX000", message: msg })).toBe(false);
    expect(isTooCloseError({ code: "P0001", message: "This clean has already started" })).toBe(false);
  });
});

describe("owner actions by status", () => {
  it("open and unassigned: assign, reschedule, cancel only", () => {
    expect(ownerActions({ status: "open", crew_id: null })).toEqual({
      assign: true, reassign: false, unassign: false, reschedule: true, cancel: true, crewNoShow: false, customerNoShow: false, any: true,
    });
  });
  it("accepted: reassign, unassign, reschedule, cancel and both no-shows", () => {
    expect(ownerActions({ status: "accepted", crew_id: "c1" })).toEqual({
      assign: false, reassign: true, unassign: true, reschedule: true, cancel: true, crewNoShow: true, customerNoShow: true, any: true,
    });
  });
  it("in progress: only customer no-show and cancel", () => {
    expect(ownerActions({ status: "in_progress", crew_id: "c1" })).toEqual({
      assign: false, reassign: false, unassign: false, reschedule: false, cancel: true, crewNoShow: false, customerNoShow: true, any: true,
    });
  });
  it("later working statuses can still be cancelled, nothing else", () => {
    for (const status of ["scope_adjustment_pending", "pending_review", "touch_up"] as JobStatus[]) {
      const a = ownerActions({ status, crew_id: "c1" });
      expect(a.cancel).toBe(true);
      expect([a.assign, a.reassign, a.unassign, a.reschedule, a.crewNoShow, a.customerNoShow]).toEqual(Array(6).fill(false));
    }
  });
  it("finished jobs have no actions", () => {
    for (const status of ["completed", "cancelled"] as JobStatus[]) expect(ownerActions({ status, crew_id: "c1" }).any).toBe(false);
  });
});

describe("crew hand-back and customer change-time", () => {
  it("only the assigned cleaner, only before the clean starts", () => {
    expect(canHandBack({ status: "accepted", crew_id: "me" }, "me")).toBe(true);
    expect(canHandBack({ status: "accepted", crew_id: "other" }, "me")).toBe(false);
    expect(canHandBack({ status: "accepted", crew_id: null }, undefined)).toBe(false);
    for (const status of ALL.filter((s) => s !== "accepted")) expect(canHandBack({ status, crew_id: "me" }, "me")).toBe(false);
  });
  it("time can change only while open or accepted", () => {
    expect(ALL.filter((status) => canChangeTime({ status }))).toEqual(["open", "accepted"]);
  });
});

describe("reschedule slot math", () => {
  const now = new Date("2026-11-28T15:00:00Z"); // Sat 10:00 AM in Detroit
  const days = nextDays(14, now);

  it("reads the arrival window in Michigan time, across the clock change", () => {
    expect(windowKeyOf("2026-12-01T13:00:00Z")).toBe("morning"); // EST
    expect(windowKeyOf("2026-07-01T12:00:00Z")).toBe("morning"); // EDT
    expect(windowKeyOf("2026-12-01T22:00:00Z")).toBe("evening");
    expect(windowKeyOf("2026-12-01T13:30:00Z")).toBeNull();
    expect(windowKeyOf("2026-12-01T09:00:00Z")).toBeNull();
    expect(windowKeyOf("nope")).toBeNull();
    expect(windowKeyOf(null)).toBeNull();
  });
  it("starts on the job's own slot when it is still ahead", () => {
    const { start } = windowISO(days[3], "afternoon");
    const slot = initialSlot({ scheduled_window: start }, days, now);
    expect(dayKey(slot.day!)).toBe(dayKey(days[3]));
    expect(slot.win).toBe("afternoon");
    expect(isSameSlot({ scheduled_window: start }, slot)).toBe(true);
  });
  it("starts with nothing picked when the job's slot has passed or is off the picker", () => {
    const passed = initialSlot({ scheduled_window: windowISO(days[0], "morning").start }, days, now);
    expect(passed).toEqual({ day: null, win: null });
    const far = initialSlot({ scheduled_window: "2027-03-01T13:00:00Z" }, days, now);
    expect(far).toEqual({ day: null, win: null });
    expect(isSameSlot({ scheduled_window: "2027-03-01T13:00:00Z" }, far)).toBe(false);
    // An off-grid window (10 AM–3 PM) on a day that is on the picker is not a bookable slot either.
    const offGrid = new Date(windowISO(days[3], "morning").start);
    offGrid.setHours(offGrid.getHours() + 2);
    expect(initialSlot({ scheduled_window: offGrid.toISOString() }, days, now)).toEqual({ day: null, win: null });
  });
  it("with a booking horizon, starts on a slot beyond the day strip (the calendar reaches it)", () => {
    const far = windowISO(new Date(days[0].getTime() + 40 * 86_400_000), "midday").start;
    const latest = new Date(now.getTime() + 90 * 86_400_000);
    const slot = initialSlot({ scheduled_window: far }, days, now, latest);
    expect(slot.win).toBe("midday");
    expect(isSameSlot({ scheduled_window: far }, slot)).toBe(true);
    // Past the horizon nothing is preselected, and the last day only offers windows inside it.
    expect(initialSlot({ scheduled_window: far }, days, now, new Date(now.getTime() + 30 * 86_400_000))).toEqual({ day: null, win: null });
    expect(windowForDay(slot.day!, "evening", now, new Date(far))).toBe("morning");
  });
  it("a different day or window is a change; an unfinished pick is not the same slot", () => {
    const { start } = windowISO(days[3], "afternoon");
    expect(isSameSlot({ scheduled_window: start }, { day: days[3], win: "evening" })).toBe(false);
    expect(isSameSlot({ scheduled_window: start }, { day: days[4], win: "afternoon" })).toBe(false);
    expect(isSameSlot({ scheduled_window: start }, { day: days[3], win: null })).toBe(false);
  });
  it("keeps the window when switching days unless it has passed there", () => {
    expect(windowForDay(days[2], "evening", now)).toBe("evening");
    expect(windowForDay(days[0], "morning", now)).toBe("midday");
    expect(windowForDay(days[2], null, now)).toBe("morning");
  });
});

describe("recurring visits wording", () => {
  it("turns cadence days into words", () => {
    expect(cadenceWords(7)).toBe("every week");
    expect(cadenceWords(14)).toBe("every 2 weeks");
    expect(cadenceWords(28)).toBe("every 4 weeks");
    expect(cadenceWords(10)).toBe("every 10 days");
    expect(cadenceWords(1)).toBe("every day");
    expect(cadenceWords(null)).toBe("on your plan's schedule");
  });
  it("prefers the plan row's cadence and falls back to the contract defaults", () => {
    expect(cadenceDays("plus", 21)).toBe(21);
    expect(cadenceDays("plus", "14" as unknown as number)).toBe(14);
    expect(cadenceDays("essential")).toBe(28);
    expect(cadenceDays("plus", null)).toBe(14);
    expect(cadenceDays("premium", 0)).toBe(7);
    expect(cadenceDays(null)).toBeNull();
  });
  it("summarises a saved preference and prompts when unset or invalid", () => {
    expect(visitSummary(14, 2, "morning")).toBe("Every 2 weeks on Tuesday mornings (8–11 AM)");
    expect(visitSummary(7, 0, "evening")).toBe("Every week on Sunday evenings (5–8 PM)");
    expect(visitSummary(28, null, null)).toBe("Every 4 weeks — pick a day and time");
    expect(visitSummary(14, 9, "morning")).toBe("Every 2 weeks — pick a day and time");
    expect(visitSummary(14, 2, "night")).toBe("Every 2 weeks — pick a day and time");
  });
  it("finds the next upcoming maintenance visit", () => {
    const now = new Date("2026-11-28T15:00:00Z");
    const job = (id: string, booking_type: string, status: string, scheduled_window: string) =>
      ({ id, booking_type, status, scheduled_window }) as never as { id: string; booking_type: "subscription_maintenance"; status: JobStatus; scheduled_window: string };
    const jobs = [
      job("late", "subscription_maintenance", "open", "2026-12-20T13:00:00Z"),
      job("past", "subscription_maintenance", "accepted", "2026-11-20T13:00:00Z"),
      job("cancelled", "subscription_maintenance", "cancelled", "2026-12-01T13:00:00Z"),
      job("one-time", "one_time", "open", "2026-11-30T13:00:00Z"),
      job("next", "subscription_maintenance", "accepted", "2026-12-08T13:00:00Z"),
    ];
    expect(nextVisit(jobs, now)?.id).toBe("next");
    expect(nextVisit(jobs.slice(1, 4), now)).toBeNull();
  });
  it("words the generate-now result", () => {
    expect(recurringResult(0)).toBe("No visits are due in the next 14 days.");
    expect(recurringResult(1)).toBe("1 visit scheduled");
    expect(recurringResult("3")).toBe("3 visits scheduled");
    expect(recurringResult(null)).toBe("No visits are due in the next 14 days.");
  });
  it("words the cleaner's workload", () => {
    expect(activeJobsLabel(0)).toBe("No active jobs");
    expect(activeJobsLabel(1)).toBe("1 active job");
    expect(activeJobsLabel("4")).toBe("4 active jobs");
  });
});
