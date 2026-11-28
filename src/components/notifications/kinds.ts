import {
  AlarmClock,
  Banknote,
  Bell,
  CalendarCheck,
  CalendarClock,
  CalendarPlus,
  Camera,
  CircleCheck,
  CircleX,
  ClipboardCheck,
  ListChecks,
  ListPlus,
  MessageCircle,
  Play,
  Sparkles,
  Undo2,
  UserCheck,
  UserMinus,
  Users,
  Wrench,
} from "lucide-react";

type Icon = React.ComponentType<{ className?: string }>;
export type KindTone = "brand" | "good" | "warn" | "bad" | "muted";

const KINDS: Record<string, { icon: Icon; tone: KindTone }> = {
  job_available: { icon: Sparkles, tone: "brand" },
  job_booked: { icon: CalendarPlus, tone: "brand" },
  crew_assigned: { icon: UserCheck, tone: "good" },
  job_assigned: { icon: ClipboardCheck, tone: "brand" },
  job_unassigned: { icon: UserMinus, tone: "bad" },
  job_released: { icon: Undo2, tone: "warn" },
  crew_changed: { icon: Users, tone: "brand" },
  job_started: { icon: Play, tone: "brand" },
  scope_requested: { icon: ListPlus, tone: "warn" },
  scope_answered: { icon: ListChecks, tone: "brand" },
  review_ready: { icon: Camera, tone: "warn" },
  review_reminder: { icon: AlarmClock, tone: "warn" },
  touch_up_requested: { icon: Wrench, tone: "warn" },
  job_completed: { icon: CircleCheck, tone: "good" },
  job_paid_out: { icon: Banknote, tone: "good" },
  job_cancelled: { icon: CircleX, tone: "bad" },
  job_rescheduled: { icon: CalendarClock, tone: "warn" },
  visit_scheduled: { icon: CalendarCheck, tone: "brand" },
  visit_reminder: { icon: AlarmClock, tone: "brand" },
  new_message: { icon: MessageCircle, tone: "brand" },
};

/** Icon + colour for a notification kind; unknown kinds (added by a later migration) get the bell. */
export function kindLook(kind: string): { icon: Icon; tone: KindTone } {
  return KINDS[kind] ?? { icon: Bell, tone: "muted" };
}

export const TONE_CLASS: Record<KindTone, string> = {
  brand: "bg-brand-soft text-brand-dark",
  good: "bg-emerald-100 text-emerald-700",
  warn: "bg-amber-100 text-amber-800",
  bad: "bg-red-100 text-red-700",
  muted: "bg-surface-2 text-ink-2",
};
