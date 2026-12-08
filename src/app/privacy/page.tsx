import Link from "next/link";
import { ArrowLeft } from "lucide-react";

export default function PrivacyPage() {
  return (
    <div className="min-h-dvh bg-surface text-ink">
      <div className="mx-auto max-w-2xl px-4 py-8">
        <Link href="/" className="mb-6 inline-flex items-center gap-1.5 text-sm font-semibold text-brand hover:underline">
          <ArrowLeft className="h-4 w-4" /> Back to ClearSweep
        </Link>
        <div className="rounded-2xl border border-line bg-card p-6 shadow-card space-y-5">
          <div>
            <p className="text-xs font-extrabold uppercase tracking-wider text-brand">ClearSweep by BrightClean</p>
            <h1 className="mt-1 text-2xl font-extrabold">Privacy Policy</h1>
            <p className="mt-1 text-xs text-ink-3">Last updated: December 8, 2026</p>
          </div>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">1. What We Collect</h2>
            <p>
              We collect your name, email address, phone number, service address, home specifications, optional door or
              entry instructions, room photos uploaded for booking and verification, chat messages, and payment metadata
              needed to provide home-cleaning services.
            </p>
          </section>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">2. Home Photos, Addresses &amp; Door Codes</h2>
            <p>
              Before a cleaner accepts a job, only your approximate neighborhood/city and room count are shown on the
              crew radar—never your street address, door code, or interior photos. Once a cleaner accepts your clean,
              your address and room photos are accessible strictly via short-lived signed links to you, your assigned
              cleaner, and BrightClean management. Private entry instructions are visible to your assigned cleaner only
              while the clean is active and are hidden automatically once the clean is submitted or closed.
            </p>
          </section>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">3. Payment Data</h2>
            <p>
              Card numbers are entered directly into Stripe Elements and never touch ClearSweep servers. We store only
              your Stripe customer reference, card brand, and last four digits for display and receipts.
            </p>
          </section>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">4. Text Messages &amp; Notifications</h2>
            <p>
              SMS alerts are strictly opt-in for visit reminders and cleaner arrival notices. You can opt out at any
              time by replying <strong>STOP</strong> to any message or turning off Text Alerts in your Account settings.
              We never sell your phone number or personal information.
            </p>
          </section>

          <section className="space-y-2 text-sm text-ink-2">
            <h2 className="text-base font-bold text-ink">5. Questions &amp; Deletion Requests</h2>
            <p>
              To request account deletion or a copy of your data, contact BrightClean via the{" "}
              <Link href="/help" className="font-semibold text-brand underline">
                Help &amp; Support
              </Link>{" "}
              page.
            </p>
          </section>
        </div>
      </div>
    </div>
  );
}
