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
  Car,
  HandCoins,
  Hourglass,
  Star,
  StarHalf,
  CreditCard,
  ReceiptText,
  RotateCcw,
  ShieldAlert,
  TriangleAlert,
  ListChecks,
  ListPlus,
  MessageCircle,
  Play,
  Sparkles,
  Undo2,
  UserCheck,
  UserMinus,
  UserX,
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
  // Payments (phase 3)
  payment_failed: { icon: TriangleAlert, tone: "bad" },
  payment_succeeded: { icon: ReceiptText, tone: "good" },
  refund_issued: { icon: RotateCcw, tone: "good" },
  card_needed: { icon: CreditCard, tone: "warn" },
  payment_alert: { icon: ShieldAlert, tone: "bad" },
  // 0.8
  tip_received: { icon: HandCoins, tone: "good" },
  rating_received: { icon: Star, tone: "good" },
  low_rating: { icon: StarHalf, tone: "warn" },
  on_the_way: { icon: Car, tone: "brand" },
  // 1.5
  late_start: { icon: Hourglass, tone: "bad" },
  no_cleaner: { icon: UserX, tone: "warn" },
};

/** Headline to show when a notification row arrives without its own title. */
const FALLBACK_TITLE: Record<string, string> = {
  payment_failed: "Payment didn't go through",
  payment_succeeded: "Payment received",
  refund_issued: "Refund on its way",
  card_needed: "Add a card to keep your visits",
  payment_alert: "A payment needs your attention",
};
export function kindTitle(kind: string, title: string | null | undefined): string {
  return (title ?? "").trim() || FALLBACK_TITLE[kind] || "Update";
}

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
