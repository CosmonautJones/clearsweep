// Demo only (0.8.1): "view the demo as a simulated person". Pure parts: reading `demo_cast()` and
// telling a seat from a simulated account. Unit-tested in demoCast.test.ts.
import type { Role } from "./types";

export const DEMO_DOMAIN = "@clearsweep.demo";

export type CastTag =
  | "busiest_cleaner"
  | "cleaner_today"
  | "new_cleaner"
  | "plan_member"
  | "touch_up"
  | "review_waiting"
  | "scope_change"
  | "upcoming"
  | "cancelled"
  | "regular";

export interface CastMember {
  id: string;
  email: string;
  name: string;
  role: Extract<Role, "crew" | "customer">;
  tag: CastTag | null;
  description: string;
}

const TAGS: CastTag[] = ["busiest_cleaner", "cleaner_today", "new_cleaner", "plan_member", "touch_up", "review_waiting", "scope_change", "upcoming", "cancelled", "regular"];
const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

export const isDemoEmail = (email: string | null | undefined) => !!email && email.toLowerCase().endsWith(DEMO_DOMAIN);

/**
 * `demo_cast()` → the people the menu can offer: only accounts that can be signed in to
 * (`signin_ready`), only demo addresses, cleaners first as the database sends them, 12 at most.
 * Anything malformed is dropped, so a surprise from the database hides a row rather than breaking the menu.
 */
export function parseCast(raw: unknown): CastMember[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: CastMember[] = [];
  for (const r of raw as Record<string, unknown>[]) {
    if (!r || typeof r !== "object" || r.signin_ready !== true) continue;
    const id = str(r.id), email = str(r.email).toLowerCase(), name = str(r.name);
    const role = r.role === "crew" || r.role === "customer" ? r.role : null;
    if (!id || !name || !role || !isDemoEmail(email) || seen.has(email)) continue;
    seen.add(email);
    out.push({ id, email, name, role, tag: TAGS.includes(r.tag as CastTag) ? (r.tag as CastTag) : null, description: str(r.description) || (role === "crew" ? "Cleaner" : "Customer") });
  }
  return out.slice(0, 12);
}

/**
 * Who the demo is being viewed as: one of the four seats (matched on the seat's own address), a
 * simulated person (any other demo address), or neither (someone who signed up on the demo).
 */
export function demoViewer<Seat extends string>(email: string | null | undefined, seats: Record<Seat, { email: string }>): { kind: "seat"; seat: Seat } | { kind: "simulated" } | { kind: "other" } {
  const e = (email ?? "").toLowerCase();
  const seat = (Object.keys(seats) as Seat[]).find((s) => seats[s].email.toLowerCase() === e);
  if (seat) return { kind: "seat", seat };
  return isDemoEmail(e) ? { kind: "simulated" } : { kind: "other" };
}
