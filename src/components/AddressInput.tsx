"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { CircleCheck, Loader2, MapPin } from "lucide-react";
import { useAuth } from "@/components/providers/AuthProvider";
import { demoGeocode } from "@/lib/geo";
import { GEOCODE_MAX_CHARS, GEOCODE_MIN_CHARS, cleanQuery, type GeocodeResult } from "@/lib/geocode/types";
import { IS_DEMO, IS_LIVE } from "@/lib/mode";

export interface AddressValue {
  address: string;
  lat: number;
  lng: number;
  /** The server's signature over this place (30 minutes). Absent in the demo and on servers that don't sign. */
  token?: string;
}

const DEBOUNCE_MS = 300;
/** Shortest free-text address the demo locates on its own (same rule the wizard always had). */
const DEMO_MIN_CHARS = 5;

type Lookup =
  | { state: "idle" }
  | { state: "searching" }
  | { state: "done"; query: string; results: GeocodeResult[] }
  | { state: "error"; message: string };

function lookupError(status: number): string {
  if (status === 401) return "Your session expired. Sign in again to look up addresses.";
  if (status === 429) return "Too many searches. Wait a minute, then keep typing.";
  if (status === 503) return "Address lookup isn't available right now.";
  return "Couldn't look up addresses. Check your connection and keep typing to retry.";
}

/**
 * Address field with suggestions from GET /api/geocode.
 *
 * `resolved` says whether `value` already has coordinates. Every edit calls
 * `onChange(text, place)`: `place` is `{address, lat, lng}` once the address is located, else null.
 * Live mode: only picking a suggestion locates the address; typing again un-resolves it.
 * Demo mode: free text is located by the demo geocoder as before, and suggestions are a convenience.
 */
export function AddressInput({
  value,
  resolved,
  onChange,
  label,
  placeholder = "Street address, city",
  variant = "field",
  showLabel = variant === "field",
  hint,
}: {
  value: string;
  resolved: boolean;
  onChange: (text: string, place: AddressValue | null) => void;
  label: string;
  placeholder?: string;
  /** "hero": the large booking-wizard field. "field": compact form field with a visible label. */
  variant?: "hero" | "field";
  showLabel?: boolean;
  hint?: React.ReactNode;
}) {
  const { session } = useAuth();
  const token = session?.access_token;
  const id = useId();
  const listId = `${id}-list`;
  const statusId = `${id}-status`;
  const [query, setQuery] = useState<string | null>(null); // text to look up; null = nothing to look up
  const [lookup, setLookup] = useState<Lookup>({ state: "idle" });
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const listRef = useRef<HTMLUListElement>(null);
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => void (closing.current && clearTimeout(closing.current)), []);

  // ---- debounced, abortable lookup ----
  useEffect(() => {
    const q = cleanQuery(query);
    if (!q) {
      setLookup({ state: "idle" });
      return;
    }
    if (!token) {
      setLookup({ state: "error", message: lookupError(401) });
      return;
    }
    const ctrl = new AbortController();
    setLookup({ state: "searching" });
    const timer = setTimeout(async () => {
      try {
        const res = await fetch(`/api/geocode?q=${encodeURIComponent(q)}`, {
          headers: { Authorization: `Bearer ${token}` },
          signal: ctrl.signal,
          cache: "no-store",
        });
        if (!res.ok) throw new Error(lookupError(res.status));
        const body = (await res.json()) as { results?: GeocodeResult[] };
        let results = (Array.isArray(body.results) ? body.results : []).filter(
          (r) => r && typeof r.label === "string" && Number.isFinite(r.lat) && Number.isFinite(r.lng),
        );
        // Without a geocoding key the demo server just echoes the text back: not worth offering.
        if (IS_DEMO) results = results.filter((r) => r.label.trim().toLowerCase() !== q.toLowerCase());
        if (ctrl.signal.aborted) return;
        setLookup({ state: "done", query: q, results });
        setActive(-1);
      } catch (e) {
        if (ctrl.signal.aborted) return;
        setLookup({ state: "error", message: e instanceof Error && e.name !== "TypeError" ? e.message : lookupError(0) });
      }
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [query, token]);

  const results = lookup.state === "done" ? lookup.results : [];
  const showList = open && results.length > 0;

  // Keep the whole list clear of the sticky bottom bars when it opens.
  useEffect(() => {
    if (showList) listRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }, [showList, results.length]);

  const pick = useCallback(
    (r: GeocodeResult) => {
      const token = (r as GeocodeResult & { token?: unknown }).token;
      onChange(r.label, { address: r.label, lat: r.lat, lng: r.lng, ...(typeof token === "string" && token ? { token } : {}) });
      setQuery(null);
      setOpen(false);
      setActive(-1);
    },
    [onChange],
  );

  const type = (text: string) => {
    const t = text.trim();
    const place = IS_DEMO && t.length >= DEMO_MIN_CHARS ? (([lat, lng]) => ({ address: t, lat, lng }))(demoGeocode(t)) : null;
    onChange(text, place);
    setQuery(text);
    setOpen(true);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      if (showList) e.preventDefault();
      setOpen(false);
      setActive(-1);
      return;
    }
    if (!results.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      setActive((i) => {
        if (!showList) return e.key === "ArrowDown" ? 0 : results.length - 1;
        return e.key === "ArrowDown" ? (i + 1) % results.length : (i <= 0 ? results.length : i) - 1;
      });
    } else if (e.key === "Enter" && showList && active >= 0 && results[active]) {
      e.preventDefault();
      pick(results[active]);
    }
  };

  const typed = value.trim();
  const needsPick = IS_LIVE && !resolved && typed.length > 0;
  let status: { text: string; tone: "muted" | "error" | "warn" | "ok" } | null = null;
  if (open && lookup.state === "searching") status = { text: "Searching…", tone: "muted" };
  else if (lookup.state === "error" && (IS_LIVE || open)) status = { text: lookup.message, tone: "error" };
  else if (open && lookup.state === "done" && !results.length && IS_LIVE)
    status = { text: "No matches. Check the street number and city, or add a ZIP code.", tone: "warn" };
  else if (needsPick && typed.length < GEOCODE_MIN_CHARS) status = { text: "Keep typing to see matching addresses", tone: "muted" };
  else if (needsPick && !showList) status = { text: "Choose your address from the suggestions to continue", tone: "warn" };
  else if (needsPick) status = { text: "Choose your address from the list", tone: "muted" };
  else if (IS_LIVE && resolved && typed && !hint) status = { text: "Address confirmed", tone: "ok" };

  const input = (
    <input
      id={id}
      value={value}
      onChange={(e) => type(e.target.value)}
      onFocus={() => {
        if (closing.current) clearTimeout(closing.current);
        setOpen(true);
        // Unconfirmed text (a restored draft, an old profile address): look it up without retyping.
        if (IS_LIVE && !resolved && query === null && typed.length >= GEOCODE_MIN_CHARS) setQuery(value);
      }}
      onBlur={() => {
        // A beat later, so a tap on a suggestion lands before the list goes away.
        closing.current = setTimeout(() => setOpen(false), 150);
      }}
      onKeyDown={onKeyDown}
      placeholder={placeholder}
      maxLength={GEOCODE_MAX_CHARS}
      autoComplete={IS_LIVE ? "off" : "street-address"}
      autoCorrect="off"
      spellCheck={false}
      enterKeyHint="search"
      role="combobox"
      aria-label={showLabel ? undefined : label}
      aria-autocomplete="list"
      aria-expanded={showList}
      aria-controls={listId}
      aria-activedescendant={showList && active >= 0 ? `${id}-opt-${active}` : undefined}
      aria-describedby={statusId}
      aria-invalid={needsPick && !open ? true : undefined}
      className={
        variant === "hero"
          ? "w-full min-w-0 bg-transparent py-3.5 text-[15px] font-semibold outline-none placeholder:font-normal placeholder:text-ink-3"
          : "h-11 w-full min-w-0 bg-transparent text-[15px] outline-none"
      }
    />
  );
  const trailing =
    open && lookup.state === "searching" ? (
      <Loader2 className="h-4 w-4 shrink-0 animate-spin text-ink-3" aria-hidden />
    ) : IS_LIVE && resolved && typed ? (
      <CircleCheck className="h-5 w-5 shrink-0 text-emerald-600" aria-hidden />
    ) : null;

  return (
    <div>
      {showLabel && (
        <label htmlFor={id} className="text-xs font-semibold text-ink-2">
          {label}
        </label>
      )}
      <div
        className={clsx(
          "flex items-center gap-2 bg-white px-3 focus-within:border-brand",
          variant === "hero" ? "rounded-2xl border-2" : "rounded-xl border",
          showLabel && "mt-1",
          needsPick && !open ? "border-warn" : "border-line",
        )}
      >
        {variant === "hero" && <MapPin className="h-5 w-5 shrink-0 text-brand" aria-hidden />}
        {input}
        {trailing}
      </div>

      {/* In the page flow (not a floating layer), so it can't be clipped by a sheet or hidden under a sticky bar. */}
      <ul
        ref={listRef}
        id={listId}
        role="listbox"
        aria-label="Address suggestions"
        hidden={!showList}
        className="mt-1.5 scroll-mb-[calc(var(--cs-bar-h,0px)+88px)] overflow-hidden rounded-2xl border border-line bg-white shadow-card"
      >
        {results.map((r, i) => (
          <li
            key={`${r.label}|${r.lat}|${r.lng}`}
            id={`${id}-opt-${i}`}
            role="option"
            aria-selected={i === active}
            // Keep focus in the input so the list doesn't close before the tap lands.
            onPointerDown={(e) => e.preventDefault()}
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => pick(r)}
            // Real pointer movement only: a list that scrolls under a resting mouse must not steal the keyboard's place.
            onMouseMove={(e) => (e.movementX || e.movementY) && i !== active && setActive(i)}
            className={clsx(
              "flex min-h-11 cursor-pointer items-center gap-2 px-3 py-2 text-sm font-semibold leading-snug",
              i > 0 && "border-t border-line",
              i === active ? "bg-brand-soft text-brand-dark" : "text-ink active:bg-surface-2",
            )}
          >
            <MapPin className="h-4 w-4 shrink-0 text-ink-3" aria-hidden />
            <span className="min-w-0 break-words">{r.label}</span>
          </li>
        ))}
      </ul>

      <p
        id={statusId}
        role="status"
        aria-live="polite"
        className={clsx(
          "text-xs",
          (status || hint) && "mt-1.5",
          !status && "text-ink-3",
          status?.tone === "muted" && "text-ink-3",
          status?.tone === "error" && "font-semibold text-danger",
          status?.tone === "warn" && "font-semibold text-amber-700",
          status?.tone === "ok" && "font-semibold text-emerald-700",
        )}
      >
        {status?.text ?? hint}
      </p>
    </div>
  );
}
