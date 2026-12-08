import Link from "next/link";

export default function NotFound() {
  return (
    <div className="flex min-h-dvh flex-col items-center justify-center bg-surface px-4 text-center text-ink">
      <div className="w-full max-w-sm rounded-2xl border border-line bg-card p-6 shadow-card">
        <p className="text-xs font-extrabold uppercase tracking-wider text-brand">ClearSweep</p>
        <h1 className="mt-2 text-2xl font-extrabold">Page not found</h1>
        <p className="mt-2 text-sm text-ink-2">
          That link may have moved or expired. Head back to your ClearSweep home screen.
        </p>
        <div className="mt-5 flex flex-col gap-2">
          <Link
            href="/"
            className="inline-flex h-11 items-center justify-center rounded-full bg-brand px-5 text-sm font-bold text-white hover:bg-brand-dark"
          >
            Go home
          </Link>
          <Link href="/help" className="text-xs font-semibold text-ink-3 hover:text-ink">
            Need help?
          </Link>
        </div>
      </div>
    </div>
  );
}
