"use client";

import { Suspense, use } from "react";
import Link from "next/link";
import { useAuth } from "@/components/providers/AuthProvider";
import { Card, PageLoader } from "@/components/ui";
import { BookWizard } from "@/components/customer/booking/BookWizard";
import { decodeAssist } from "@/lib/assistant/link";

/**
 * 1.10.0: the booking link a customer's AI assistant hands them. It opens the normal booking screen
 * with the home and time filled in. The customer checks it, adds the address and pays the deposit
 * themselves; nothing is booked before that. A link that can't be read opens a plain explanation.
 */
function AssistWizard({ code }: { code: string }) {
  const { session } = useAuth();
  const assist = decodeAssist(code);
  if (!assist)
    return (
      <Card className="p-5">
        <h1 className="text-lg font-extrabold tracking-tight">This booking link can&apos;t be read</h1>
        <p className="mt-1 text-sm text-ink-2">It may have been cut short when it was copied. You can book the clean here instead.</p>
        <Link href="/customer/book" className="mt-3 inline-block text-sm font-medium underline">
          Book a clean
        </Link>
      </Card>
    );
  return <BookWizard key={`${session?.user.id}:assist:${code}`} assist={assist} assistCode={code} />;
}

export default function AssistBookPage({ params }: { params: Promise<{ code: string }> }) {
  const { code } = use(params);
  return (
    <Suspense fallback={<PageLoader />}>
      <AssistWizard code={code} />
    </Suspense>
  );
}
