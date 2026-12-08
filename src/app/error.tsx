"use client";

import Link from "next/link";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-surface px-4 text-center text-ink">
      <div className="w-full max-w-sm rounded-2xl border border-line bg-card p-6 shadow-card">
        <p className="text-xs font-extrabold uppercase tracking-wider text-brand">ClearSweep</p>
        <h1 className="mt-2 text-xl font-extrabold">Something went wrong</h1>
        <p className="mt-2 text-sm text-ink-2">
          {error?.message ? "We hit an unexpected hiccup loading this screen." : "Please try again."}
        </p>
        <div className="mt-5 flex flex-col gap-2">
          <button
            type="button"
            onClick={() => reset()}
            className="inline-flex h-11 items-center justify-center rounded-full bg-brand px-5 text-sm font-bold text-white hover:bg-brand-dark"
          >
            Try again
          </button>
          <Link href="/" className="text-xs font-semibold text-ink-3 hover:text-ink">
            Return home
          </Link>
        </div>
      </div>
    </div>
  );
}
