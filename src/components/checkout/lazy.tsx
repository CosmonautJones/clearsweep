"use client";

import dynamic from "next/dynamic";
import { Loader2 } from "lucide-react";

function CardLoader() {
  return (
    <div role="status" className="fixed inset-0 z-[1000] flex items-center justify-center bg-black/40">
      <div className="flex items-center gap-2 rounded-2xl bg-card px-5 py-3.5 text-sm font-semibold text-ink shadow-xl">
        <Loader2 className="h-4 w-4 animate-spin text-brand" /> Loading secure card form…
      </div>
    </div>
  );
}

// Stripe's SDK lives behind these two imports, so pages in simulated mode (the whole demo) never
// download it. Each is rendered only once the payments mode is known to be `stripe`.
export const LazyStripeCheckout = dynamic(() => import("./StripeCheckout").then((m) => m.StripeCheckout), {
  ssr: false,
  loading: () => <CardLoader />,
});
export const LazyCardSheet = dynamic(() => import("./CardSheet").then((m) => m.CardSheet), {
  ssr: false,
  loading: () => <CardLoader />,
});
