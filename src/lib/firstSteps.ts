// Pure rules for the owner's "first steps" checklist and the cleaner-vetting labels. Unit-tested.
import type { CleanerBadges, CrewVetting } from "./types";

export type FirstStepId = "prices" | "hub" | "crew";

export interface FirstStepsInput {
  /** Every job the business has ever had, any status. */
  totalJobs: number;
  /** `rate_card.updated_by`: set once the owner has saved the rates themselves. */
  ratesSavedBy: string | null | undefined;
  /** The owner confirmed the hub address on this device, or changed the hubs. */
  hubConfirmed: boolean;
  /** Crew members plus invites still waiting. Null while the crew list is loading or unavailable. */
  crewOrInvites: number | null;
}

/**
 * Which first steps are still to do. Nothing once the business has a job (the overview then has
 * real numbers to show), and each step drops out as soon as it is done.
 */
export function firstSteps(input: FirstStepsInput): FirstStepId[] {
  if (input.totalJobs > 0) return [];
  const todo: FirstStepId[] = [];
  if (!input.ratesSavedBy) todo.push("prices");
  if (!input.hubConfirmed) todo.push("hub");
  if (input.crewOrInvites === 0) todo.push("crew");
  return todo;
}

const HUB_KEY = "clearsweep.owner.hubChecked";

/** Remembered per owner on this device: there is nothing in the database that says "I looked at it". */
export function hubConfirmedOnDevice(ownerId: string | null | undefined): boolean {
  if (!ownerId) return false;
  try {
    return localStorage.getItem(`${HUB_KEY}:${ownerId}`) === "1";
  } catch {
    return false;
  }
}
export function confirmHubOnDevice(ownerId: string | null | undefined) {
  if (!ownerId) return;
  try {
    localStorage.setItem(`${HUB_KEY}:${ownerId}`, "1");
  } catch {
    // Without storage the step simply stays until the first job arrives.
  }
}

// ---------- Cleaner vetting ----------
const bool = (v: unknown) => v === true;

/** `list_crew().members[].vetting`, or undefined when this database has no vetting. */
export function parseVetting(v: unknown): CrewVetting | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  const id = bool(r.id_checked);
  const background = bool(r.background_checked);
  return {
    id_checked: id,
    background_checked: background,
    insured: bool(r.insured),
    note: typeof r.note === "string" && r.note.trim() ? r.note : null,
    checked_at: typeof r.checked_at === "string" ? r.checked_at : null,
    cleared: id && background,
  };
}

/** `job_cleaner_badges(p_job_id)`: null when there is nothing to show (or the function is missing). */
export function parseBadges(v: unknown): CleanerBadges | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const b = { id_checked: bool(r.id_checked), background_checked: bool(r.background_checked), insured: bool(r.insured), checked_at: typeof r.checked_at === "string" ? r.checked_at : null };
  return b.id_checked || b.background_checked || b.insured ? b : null;
}

/** The checks to show as badges, in a fixed order. Only what is true is ever shown. */
export function badgeLabels(b: Pick<CleanerBadges, "id_checked" | "background_checked" | "insured"> | null | undefined): string[] {
  if (!b) return [];
  return [b.id_checked && "ID checked", b.background_checked && "Background checked", b.insured && "Insured"].filter((x): x is string => !!x);
}

export const VETTING_NOTE_MAX = 500;
