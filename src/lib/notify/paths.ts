import type { Role } from "@/lib/types";

/**
 * In-app path a notification opens, by the recipient's role. Without a job (or with an id that
 * isn't a plain uuid-ish token) it is the role's home. Safe to import from client code.
 */
export function notificationPath(role: Role | null | undefined, jobId: string | null | undefined): string {
  const id = jobId && /^[A-Za-z0-9-]{1,64}$/.test(jobId) ? jobId : null;
  if (role === "owner") return id ? `/owner/jobs?job=${id}` : "/owner";
  if (role === "crew") return id ? `/crew/jobs/${id}` : "/crew";
  return id ? `/customer/jobs/${id}` : "/customer";
}

/** Path to route to when a notification is tapped; null when it has no job (just mark it read). */
export function notificationTarget(role: Role | null | undefined, jobId: string | null | undefined): string | null {
  if (!role || !jobId) return null;
  const path = notificationPath(role, jobId);
  return path.includes(jobId) ? path : null;
}
