"use client";

import { useSearchParams } from "next/navigation";
import { useAuth } from "@/components/providers/AuthProvider";
import { Suspense } from "react";
import { PageLoader } from "@/components/ui";
import { BookWizard } from "@/components/customer/booking/BookWizard";

function CustomerWizard() {
  const { session } = useAuth();
  const params = useSearchParams();
  return <BookWizard key={`${session?.user.id}:${params.toString()}`} />;
}

export default function BookPage() {
  return (
    <Suspense fallback={<PageLoader />}>
      <CustomerWizard />
    </Suspense>
  );
}
