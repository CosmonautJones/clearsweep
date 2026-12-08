import Link from "next/link";
import { ArrowLeft } from "lucide-react";

export default function TermsPage() {
  return (
    <div className="min-h-dvh bg-surface text-ink">
      <div className="mx-auto max-w-2xl px-4 py-8">
        <Link href="/" className="mb-6 inline-flex items-center gap-1.5 text-sm font-semibold text-brand hover:underline">
          <ArrowLeft className="h-4 w-4" /> Back to ClearSweep
        </Link>
        <div className="rounded-2xl border border-line bg-card p-6 shadow-card space-y-5">
          <div>
            <p className="text-xs font-extrabold uppercase tracking-wider text-brand">ClearSweep by BrightClean</p>
            <h1 className="mt-1 text-2xl font-extrabold">Terms of Service</h1>
            <p className="mt-1 text-xs text-ink-3">Last updated: December 8, 2026</p>
          </div>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">1. Service &amp; Photo Verification</h2>
            <p>
              ClearSweep connects homeowners with BrightClean cleaning professionals. Every new customer begins with a
              Baseline Deep Clean that establishes room-by-room reference photos. On every clean, your cleaner submits
              Before and After photos for your digital walk-through. You may approve the clean or request touch-ups
              within the review window (default 24 hours), after which the clean is automatically approved.
            </p>
          </section>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">2. Pricing, Deposits &amp; Card Authorization</h2>
            <p>
              Quotes are itemized based on home size, flooring, condition, tier, travel distance, and urgency. A deposit
              (typically 50%) is collected at booking and the remaining balance is charged automatically to your saved
              card upon walk-through approval or auto-approval. On-site scope adjustments require your explicit approval
              before your price changes.
            </p>
          </section>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">3. Cancellations, No-Shows &amp; Late Fees</h2>
            <p>
              Cancellations made outside the free-cancellation window shown at checkout (default 48 hours) receive a full
              deposit refund and return any redeemed deep-clean credit. Cancellations inside the free window or customer
              no-shows forfeit the deposit (or incur the stated late-cancellation fee, whichever is greater, never
              exceeding the clean price) and forfeit any deep-clean credit redeemed for that booking.
            </p>
          </section>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">4. Recurring Plans &amp; Deep-Clean Credits</h2>
            <p>
              Recurring plans carry no monthly membership fee—you pay per scheduled visit at your plan&apos;s discounted
              maintenance rate. You earn 1 complimentary Deep Clean credit for every 12 completed paid maintenance
              visits (applicable to your baseline home). You may pause, switch, skip an upcoming visit, or cancel your
              plan at any time from your account.
            </p>
          </section>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">5. Tips, Ratings &amp; Support</h2>
            <p>
              100% of customer tips go directly to the assigned cleaner. If something is missed or damaged, contact
              BrightClean through your clean&apos;s chat or the{" "}
              <Link href="/help" className="font-semibold text-brand underline">
                Help &amp; Support
              </Link>{" "}
              page within 30 days.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
