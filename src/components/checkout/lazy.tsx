"use client";

import dynamic from "next/dynamic";

// Stripe's SDK lives behind these two imports, so pages in simulated mode (the whole demo) never
// download it. Each is rendered only once the payments mode is known to be `stripe`.
export const LazyStripeCheckout = dynamic(() => import("./StripeCheckout").then((m) => m.StripeCheckout), { ssr: false });
export const LazyCardSheet = dynamic(() => import("./CardSheet").then((m) => m.CardSheet), { ssr: false });
