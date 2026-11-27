"use client";

import { Suspense } from "react";
import { PageLoader } from "@/components/ui";
import { BookWizard } from "@/components/customer/booking/BookWizard";

export default function BookPage() {
  return (
    <Suspense fallback={<PageLoader />}>
      <BookWizard />
    </Suspense>
  );
}
