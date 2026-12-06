"use client";

import { Check, Monitor, Moon, Palette, Sun } from "lucide-react";
import { useTheme } from "@/lib/themes";
import { useColorScheme, type ColorMode } from "@/lib/colorScheme";

const MODE_ICON: Record<ColorMode, typeof Sun> = { light: Sun, dark: Moon, system: Monitor };

/**
 * Look card: light / dark / system, then the brand colour. Shared by the demo settings sheet and the live
 * account menu. Both choices are saved on this device.
 */
export function ThemePicker({ hint, roomy }: { hint: React.ReactNode; roomy?: boolean }) {
  const { theme, setTheme, themes } = useTheme();
  const { mode, setMode, modes } = useColorScheme();
  return (
    <div className="rounded-2xl border border-line p-4">
      <div className="flex items-center gap-2 font-bold">
        <Palette className="h-5 w-5 text-brand" /> Theme
      </div>

      <div role="radiogroup" aria-label="Appearance" className="mt-3 grid grid-cols-3 gap-1 rounded-full bg-surface-2 p-1">
        {modes.map((m) => {
          const Icon = MODE_ICON[m.id];
          const on = mode === m.id;
          return (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={on}
              onClick={() => setMode(m.id)}
              className={`flex items-center justify-center gap-1.5 rounded-full text-sm font-semibold transition ${roomy ? "h-10" : "h-9"} ${
                on ? "bg-card text-ink shadow-card" : "text-ink-3 hover:text-ink"
              }`}
            >
              <Icon className="h-4 w-4" aria-hidden />
              {m.label}
            </button>
          );
        })}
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
