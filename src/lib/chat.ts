import type { JobPerson } from "@/lib/types";

/** The business. The owner writes under this name, and it is what a sender outside the job's customer and cleaner is called. */
export const BUSINESS_NAME = "BrightClean";
/**
 * Who a message is from, for the label above a bubble. Names come from `job_people` (the job's
 * customer and assigned cleaner): nobody's profile row is read. Anyone else on a job chat is the
 * business, so the owner shows as "BrightClean" and their own name is never sent to the others.
 */
export function senderLabel(senderId: string, people: Pick<JobPerson, "id" | "full_name" | "role">[], forOwner: boolean): string {
  const p = people.find((x) => x.id === senderId);
  if (!p) return BUSINESS_NAME;
  const name = (p.full_name ?? "").split(" · ")[0].trim() || (p.role === "customer" ? "Customer" : "Cleaner");
  return forOwner ? `${name} · ${p.role === "customer" ? "Customer" : "Cleaner"}` : name;
}
