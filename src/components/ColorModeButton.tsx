"use client";

import clsx from "clsx";
import { Moon, Sun } from "lucide-react";
import { useColorScheme } from "@/lib/colorScheme";

/**
 * One-tap light/dark switch for screens without the account menu (landing, sign-in). Sets an explicit mode;
 * "System" is in the Theme card of the menu. Styled for the white-on-brand headers it sits in.
 */
export function ColorModeButton({ className }: { className?: string }) {
  const { dark, setMode } = useColorScheme();
  const label = dark ? "Switch to light mode" : "Switch to dark mode";
  return (
    <button
      type="button"
      onClick={() => setMode(dark ? "light" : "dark")}
      aria-label={label}
      title={label}
      className={clsx("flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white transition hover:bg-white/25 active:scale-95", className)}
    >
      {dark ? <Sun className="h-5 w-5" aria-hidden /> : <Moon className="h-5 w-5" aria-hidden />}
    </button>
  );
}
