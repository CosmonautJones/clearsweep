"use client";

import { useId, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { Camera, ClipboardCheck, Eye, EyeOff, Lock, Receipt } from "lucide-react";
import { BrandMark } from "@/components/brand/BrandMark";
import { APP_VERSION } from "@/lib/version";
import { MIN_PASSWORD } from "@/lib/authLogic";
import { ColorModeButton } from "@/components/ColorModeButton";

const POINTS: { icon: React.ComponentType<{ className?: string }>; text: string }[] = [
  { icon: Camera, text: "Before and after photos of every room" },
  { icon: ClipboardCheck, text: "Approve room by room before the balance is charged" },
  { icon: Receipt, text: "The full price, deposit and cancellation terms up front" },
];

/**
 * Shared frame for the signed-out screens. On a phone: a compact brand band (same look as the
 * landing hero), then the content. From 768px up the band becomes a full-height panel on the left
 * and the content sits centred beside it, so nothing floats as a phone-width block on a wide screen.
 */
export function AuthFrame({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <div className="mx-auto flex min-h-dvh max-w-md flex-col bg-surface md:max-w-none md:flex-row">
      <header className="relative overflow-hidden bg-brand px-6 pb-11 pt-7 text-white md:flex md:w-[42%] md:max-w-xl md:shrink-0 md:flex-col md:px-10 md:py-10 lg:px-14">
        <div className="pointer-events-none absolute -right-16 -top-16 h-48 w-48 rounded-full bg-white/10 md:h-72 md:w-72" />
        <div className="pointer-events-none absolute -bottom-24 -left-10 h-44 w-44 rounded-full bg-black/10 md:h-80 md:w-80" />
        <div className="relative flex items-center gap-2">
          <Link href="/" className="flex min-h-10 items-center gap-2" aria-label={`ClearSweep home, version ${APP_VERSION}`}>
            <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-white">
              <BrandMark size={24} className="h-6 w-auto" />
            </span>
            <span className="leading-tight">
              <span className="block text-lg font-black tracking-tight">ClearSweep</span>
              <span className="block text-[10px] font-semibold uppercase tracking-wider text-white/80">by BrightClean</span>
            </span>
          </Link>
          <span className="ml-auto rounded-md bg-white/20 px-1.5 py-0.5 text-[11px] font-bold">v{APP_VERSION}</span>
          <ColorModeButton />
        </div>
        <div className="relative md:my-auto md:py-10">
          <h1 className="mt-6 text-[28px] font-black leading-[1.08] tracking-tight md:mt-0 md:text-[40px] lg:text-[44px]">{title}</h1>
          {subtitle && <p className="mt-1.5 text-[15px] leading-snug text-white/90 md:mt-3 md:max-w-sm md:text-lg">{subtitle}</p>}
          {/* Wide screens only: the panel has room to say what ClearSweep is. */}
          <ul className="mt-9 hidden max-w-sm space-y-3.5 md:block">
            {POINTS.map(({ icon: Icon, text }) => (
              <li key={text} className="flex items-center gap-3 text-[15px] font-medium leading-snug text-white/90">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-white/15">
                  <Icon className="h-[18px] w-[18px]" />
                </span>
                {text}
              </li>
            ))}
          </ul>
        </div>
        <p className="relative hidden text-xs font-medium text-white/70 md:block">Photo-verified home cleaning by BrightClean</p>
      </header>
      <main className="relative z-10 -mt-5 flex-1 px-4 pb-[max(2.5rem,env(safe-area-inset-bottom))] md:mt-0 md:flex md:items-center md:justify-center md:px-8 md:py-12">
        <div className="md:w-full md:max-w-md">{children}</div>
      </main>
    </div>
  );
}

const INPUT =
  "h-12 w-full min-w-0 rounded-xl border bg-card px-3.5 text-base text-ink outline-none transition placeholder:text-ink-3/70 focus:border-brand focus:ring-2 focus:ring-brand/20 disabled:bg-surface-2 disabled:text-ink-2 read-only:bg-surface-2 read-only:text-ink-2";

type InputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, "onChange" | "value"> & {
  label: string;
  value: string;
  onChange: (value: string) => void;
  error?: string | null;
  hint?: React.ReactNode;
  /** Shows a lock and makes the field read-only (invited email). */
  locked?: boolean;
  trailing?: React.ReactNode;
};

/** Labelled text input with inline error / hint. 16px text so iOS doesn't zoom on focus. */
export function TextField({ label, value, onChange, error, hint, locked, trailing, className, id, ...rest }: InputProps) {
  const auto = useId();
  const inputId = id ?? auto;
  const noteId = `${inputId}-note`;
  return (
    <div className={className}>
      <label htmlFor={inputId} className="mb-1.5 block text-sm font-extrabold">
        {label}
      </label>
      <div className="relative">
        <input
          {...rest}
          id={inputId}
          value={value}
          readOnly={locked || rest.readOnly}
          onChange={(e) => onChange(e.target.value)}
          aria-invalid={error ? true : undefined}
          aria-describedby={error || hint ? noteId : undefined}
          className={clsx(INPUT, error ? "border-danger" : "border-line", (locked || trailing) && "pr-12", locked && "text-ellipsis text-[15px]")}
        />
        {locked && (
          <span className="pointer-events-none absolute inset-y-0 right-0 flex w-12 items-center justify-center text-ink-3">
            <Lock className="h-4 w-4" aria-hidden />
          </span>
        )}
        {trailing}
      </div>
      {error ? (
        <p id={noteId} role="alert" className="mt-1.5 text-xs font-semibold text-danger">
          {error}
        </p>
      ) : hint ? (
        <p id={noteId} className="mt-1.5 text-xs text-ink-3">
          {hint}
        </p>
      ) : null}
    </div>
  );
}

/** Password input with a show / hide toggle. `fresh` = choosing a new password (shows the length rule). */
export function PasswordField({
  fresh,
  label = "Password",
  hint,
  ...rest
}: Omit<InputProps, "type" | "trailing" | "label" | "locked"> & { fresh?: boolean; label?: string }) {
  const [shown, setShown] = useState(false);
  return (
    <TextField
      {...rest}
      label={label}
      type={shown ? "text" : "password"}
      autoComplete={fresh ? "new-password" : "current-password"}
      autoCapitalize="none"
      autoCorrect="off"
      spellCheck={false}
      minLength={fresh ? MIN_PASSWORD : undefined}
      hint={hint ?? (fresh ? `At least ${MIN_PASSWORD} characters.` : undefined)}
      trailing={
        <button
          type="button"
          onClick={() => setShown((s) => !s)}
          aria-label={shown ? "Hide password" : "Show password"}
          aria-pressed={shown}
          className="absolute inset-y-0 right-0 flex w-12 items-center justify-center rounded-r-xl text-ink-3 hover:text-ink"
        >
          {shown ? <EyeOff className="h-5 w-5" /> : <Eye className="h-5 w-5" />}
        </button>
      }
    />
  );
}

/** Inline text link with a comfortable tap area. */
export function TextLink({ href, children, className }: { href: string; children: React.ReactNode; className?: string }) {
  return (
    <Link href={href} className={clsx("inline-flex min-h-10 items-center font-bold text-brand hover:text-brand-dark", className)}>
      {children}
    </Link>
  );
}

/** Full-width pill link styled like <Button> (for navigation, so it stays a real link). */
export function ButtonLink({
  href,
  children,
  variant = "primary",
  size = "lg",
  className,
}: {
  href: string;
  children: React.ReactNode;
  variant?: "primary" | "secondary" | "outline";
  size?: "md" | "lg";
  className?: string;
}) {
  return (
    <Link
      href={href}
      className={clsx(
        "flex w-full items-center justify-center gap-2 whitespace-nowrap rounded-full text-center font-semibold transition active:scale-[0.98]",
        size === "lg" ? "h-14 px-6 text-base max-[359px]:px-3 max-[359px]:text-[15px]" : "h-11 px-5 text-[15px] max-[359px]:px-3",
        {
          primary: "bg-brand text-white hover:bg-brand-dark",
          secondary: "bg-surface-2 text-ink hover:bg-line",
          outline: "border-2 border-ink bg-card text-ink hover:bg-surface-2",
        }[variant],
        className,
      )}
    >
      {children}
    </Link>
  );
}

/** "Check your email" style confirmation panel. */
export function StatusPanel({
  icon,
  title,
  children,
  tone = "brand",
}: {
  icon: React.ReactNode;
  title: string;
  children: React.ReactNode;
  tone?: "brand" | "muted";
}) {
  return (
    <div className="flex flex-col items-center text-center">
      <span
        className={clsx(
          "flex h-14 w-14 items-center justify-center rounded-full",
          tone === "brand" ? "bg-brand-soft text-brand" : "bg-surface-2 text-ink-3",
        )}
      >
        {icon}
      </span>
      <h2 className="mt-3 text-xl font-extrabold tracking-tight">{title}</h2>
      <div className="mt-1.5 space-y-2 text-sm leading-relaxed text-ink-2">{children}</div>
    </div>
  );
}
