"use client";

import { useSearchParams } from "next/navigation";
import { useAuth } from "@/components/providers/AuthProvider";
import { Suspense } from "react";
import { PageLoader } from "@/components/ui";
import { BookWizard } from "@/components/customer/booking/BookWizard";
import { stripStripeParams } from "@/lib/payments/checkoutMachine";

function CustomerWizard() {
  const { session } = useAuth();
  const params = useSearchParams();
  // Keyed by the wizard's own parameters: dropping what Stripe appended after a redirect must not
  // restart the wizard (and lose what it just learned about that payment).
  return <BookWizard key={`${session?.user.id}:${stripStripeParams(params.toString())}`} />;
}

export default function BookPage() {
  return (
    <Suspense fallback={<PageLoader />}>
      <CustomerWizard />
    </Suspense>
  );
}
