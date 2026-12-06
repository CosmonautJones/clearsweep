import { CONSENT_TEXT } from "@/lib/payments/mode";

/** The authorisation line with its checkbox. The real input covers the whole row, so the row is the tap target. */
export function ConsentBox({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <label className="relative flex min-h-12 cursor-pointer items-start gap-3 rounded-xl border border-line px-3 py-3 has-[:checked]:border-ink-3 has-[:checked]:bg-surface-2 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-brand">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="peer absolute inset-0 h-full w-full cursor-pointer opacity-0" />
      <span
        aria-hidden
        className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border-2 border-ink-3 bg-card text-transparent peer-checked:border-brand peer-checked:text-white peer-checked:bg-brand"
      >
        <svg viewBox="0 0 16 16" className="h-4 w-4" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
          <path d="M3.5 8.5l3 3 6-7" />
        </svg>
      </span>
      <span className="min-w-0 text-sm leading-snug text-ink">{CONSENT_TEXT}</span>
    </label>
  );
}
