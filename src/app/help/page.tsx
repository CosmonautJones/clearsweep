import Link from "next/link";
import { ArrowLeft, ShieldCheck, MessageSquare, CreditCard, Calendar } from "lucide-react";

export default function HelpPage() {
  return (
    <div className="min-h-dvh bg-surface text-ink">
      <div className="mx-auto max-w-2xl px-4 py-8">
        <Link href="/" className="mb-6 inline-flex items-center gap-1.5 text-sm font-semibold text-brand hover:underline">
          <ArrowLeft className="h-4 w-4" /> Back to ClearSweep
        </Link>
        <div className="rounded-2xl border border-line bg-card p-6 shadow-card space-y-6">
          <div>
            <p className="text-xs font-extrabold uppercase tracking-wider text-brand">ClearSweep by BrightClean</p>
            <h1 className="mt-1 text-2xl font-extrabold">Help &amp; Support</h1>
            <p className="mt-1 text-sm text-ink-2">
              Quick answers about bookings, photo walk-throughs, cancellations, and plans.
            </p>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-line bg-surface p-4">
              <div className="flex items-center gap-2 font-bold text-sm">
                <ShieldCheck className="h-4 w-4 text-brand" /> Photo Walk-Through
              </div>
              <p className="mt-1.5 text-xs text-ink-2">
                Every room includes Before &amp; After photos. Flag any room for a touch-up before approving, or report
                an issue within 30 days from your clean&apos;s page.
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-4">
              <div className="flex items-center gap-2 font-bold text-sm">
                <Calendar className="h-4 w-4 text-brand" /> Reschedule &amp; Cancel
              </div>
              <p className="mt-1.5 text-xs text-ink-2">
                Change your time or cancel for a full refund outside the free cancellation window (default 48h). Plan
                members can skip a visit or pause anytime.
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-4">
              <div className="flex items-center gap-2 font-bold text-sm">
                <CreditCard className="h-4 w-4 text-brand" /> Billing &amp; Tips
              </div>
              <p className="mt-1.5 text-xs text-ink-2">
                A deposit holds your window and the balance charges after approval. View and print all receipts under
                Account → Billing &amp; receipts. 100% of tips go to your cleaner.
              </p>
            </div>
            <div className="rounded-xl border border-line bg-surface p-4">
              <div className="flex items-center gap-2 font-bold text-sm">
                <MessageSquare className="h-4 w-4 text-brand" /> Contact BrightClean
              </div>
              <p className="mt-1.5 text-xs text-ink-2">
                Have an active clean? Open it and tap <strong>Message</strong> to reach your cleaner and BrightClean
                support directly. For completed cleans, use <strong>Report an issue</strong> on the clean&apos;s page.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-4 border-t border-line pt-4 text-xs text-ink-3">
            <Link href="/terms" className="font-semibold text-brand hover:underline">
              Terms of Service
            </Link>
            <Link href="/privacy" className="font-semibold text-brand hover:underline">
              Privacy Policy
            </Link>
            <Link href="/login" className="font-semibold text-ink-2 hover:underline">
              Sign in
            </Link>
          </div>
        </div>
      </div>
    </div>
  );
}
