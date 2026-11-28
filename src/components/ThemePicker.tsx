"use client";

import { Check, Palette } from "lucide-react";
import { useTheme } from "@/lib/themes";

/** Brand-colour picker card. Shared by the demo settings sheet and the live account menu. */
export function ThemePicker({ hint, roomy }: { hint: React.ReactNode; roomy?: boolean }) {
  const { theme, setTheme, themes } = useTheme();
  return (
    <div className="rounded-2xl border border-line p-4">
      <div className="flex items-center gap-2 font-bold">
        <Palette className="h-5 w-5 text-brand" /> Theme
      </div>
      <div className="mt-3 flex flex-wrap gap-2">
        {themes.map((t) => (
          <button
            key={t.id}
            onClick={() => setTheme(t.id)}
            className={`flex items-center gap-2 rounded-full border px-3 text-sm font-semibold ${roomy ? "h-10" : "py-1.5"} ${
              theme === t.id ? "border-ink bg-surface-2" : "border-line"
            }`}
            aria-pressed={theme === t.id}
          >
            <span className="h-4 w-4 rounded-full" style={{ background: t.brand }} />
            {t.label}
            {theme === t.id && <Check className="h-3.5 w-3.5" />}
          </button>
        ))}
      </div>
      <p className="mt-2 text-xs text-ink-3">{hint}</p>
    </div>
  );
}
