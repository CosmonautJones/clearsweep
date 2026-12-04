"use client";

import { useEffect, useId, useRef, useState } from "react";
import clsx from "clsx";
import { CalendarDays, Search, X } from "lucide-react";
import { RANGE_OPTIONS, SEARCH_MAX, rangeLabel, type JobsFilter, type RangeKey } from "@/lib/jobsList";

/**
 * Search box for the Jobs list. Typing waits 300 ms before it searches; Enter and the clear button act
 * at once. 16px text so iOS doesn't zoom the page when the field is focused.
 */
export function JobSearch({ value, onChange }: { value: string; onChange: (q: string) => void }) {
  const id = useId();
  const [text, setText] = useState(value);
  const sent = useRef(value);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const input = useRef<HTMLInputElement>(null);

  // The filter changed from outside (Back, "Clear filters"): show that.
  useEffect(() => {
    if (value !== sent.current) {
      sent.current = value;
      setText(value);
    }
  }, [value]);
  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const send = (q: string) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (q === sent.current) return;
    sent.current = q;
    onChange(q);
  };
  const type = (q: string) => {
    setText(q);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => send(q), 300);
  };

  return (
    <form
      role="search"
      className="relative"
      onSubmit={(e) => {
        e.preventDefault();
        send(text);
        input.current?.blur(); // puts the phone keyboard away so the results show
      }}
    >
      <label htmlFor={id} className="sr-only">
        Search jobs
      </label>
      <Search aria-hidden className="pointer-events-none absolute left-3.5 top-1/2 h-[18px] w-[18px] -translate-y-1/2 text-ink-3" />
      <input
        ref={input}
        id={id}
        type="search"
        inputMode="search"
        enterKeyHint="search"
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        maxLength={SEARCH_MAX}
        value={text}
        onChange={(e) => type(e.target.value)}
        placeholder="Name, address or cleaner"
        className="h-12 w-full rounded-2xl border border-line bg-white pl-10 pr-12 text-base text-ink shadow-card outline-none placeholder:text-ink-3 focus:border-brand focus:ring-2 focus:ring-brand/20 [&::-webkit-search-cancel-button]:hidden"
      />
      {text && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={() => {
            setText("");
            send("");
            input.current?.focus();
          }}
          className="absolute right-1 top-1/2 flex h-10 w-10 -translate-y-1/2 items-center justify-center rounded-full text-ink-3 hover:bg-surface-2 hover:text-ink"
        >
          <X className="h-[18px] w-[18px]" />
        </button>
      )}
    </form>
  );
}

/**
 * For a strip of chips that scrolls sideways on a phone: keeps the pressed one in view (after a
 * restore from the address, or when its label grows). The strip must be `position: relative`.
 */
export function usePressedInView(dep: string) {
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const strip = row.current;
    const on = strip?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!strip || !on) return;
    const left = on.offsetLeft - 16, right = on.offsetLeft + on.offsetWidth + 16;
    if (left < strip.scrollLeft) strip.scrollLeft = left;
    else if (right > strip.scrollLeft + strip.clientWidth) strip.scrollLeft = right - strip.clientWidth;
  }, [dep]);
  return row;
}

const chip = (on: boolean) =>
  clsx(
    "flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-3 text-[13px] font-semibold transition",
    on ? "border-brand bg-brand-soft text-brand-dark" : "border-line bg-white text-ink-2 hover:border-ink-3",
  );

/** Which scheduled days to show: four presets, or a from–to pair on the device's own date picker. */
export function JobDates({ filter, onChange }: { filter: JobsFilter; onChange: (next: Pick<JobsFilter, "range" | "from" | "to">) => void }) {
  const custom = filter.range === "custom";
  // The from–to fields can be open before a day is chosen (which is still "All time" as far as the list goes).
  const [open, setOpen] = useState(custom);
  useEffect(() => setOpen(custom), [custom]);
  const fromId = useId();
  const toId = useId();
  // The custom chip grows as days are picked: keep whichever chip is on in view.
  const label = custom ? rangeLabel(filter, true) : "Custom";
  const row = usePressedInView(`${open}|${label}|${filter.range}`);
  const preset = (key: Exclude<RangeKey, "custom">) => {
    setOpen(false);
    onChange({ range: key, from: "", to: "" });
  };
  const setDay = (which: "from" | "to", day: string) => {
    const next = { from: filter.from, to: filter.to, [which]: day };
    onChange(next.from || next.to ? { range: "custom", ...next } : { range: "all", from: "", to: "" });
    // Emptying both fields leaves them open: the person is still choosing.
    setOpen(true);
  };

  return (
    <div>
      <div ref={row} role="group" aria-label="Dates" className="relative -mx-4 flex items-center gap-1.5 overflow-x-auto px-4 [scrollbar-width:none]">
        <CalendarDays aria-hidden className="h-4 w-4 shrink-0 text-ink-3" />
        {RANGE_OPTIONS.map((o) => (
          <button key={o.key} type="button" aria-pressed={!open && filter.range === o.key} onClick={() => preset(o.key)} className={chip(!open && filter.range === o.key)}>
            {o.label}
          </button>
        ))}
        <button
          type="button"
          aria-pressed={open}
          aria-expanded={open}
          onClick={() => {
            if (open && custom) onChange({ range: "all", from: "", to: "" });
            setOpen(!open);
          }}
          className={chip(open)}
        >
          {label}
        </button>
      </div>
      {open && (
        <div className="mt-2 grid grid-cols-2 gap-2 rounded-2xl border border-line bg-white p-2.5">
          <div className="min-w-0">
            <label htmlFor={fromId} className="mb-1 block px-1 text-[11px] font-bold uppercase tracking-wider text-ink-3">
              From
            </label>
            <input
              id={fromId}
              type="date"
              value={filter.from}
              max={filter.to || undefined}
              onChange={(e) => setDay("from", e.target.value)}
              className="h-11 w-full min-w-0 appearance-none rounded-xl border border-line bg-surface px-2.5 text-base text-ink outline-none focus:border-brand focus:ring-2 focus:ring-brand/20 max-[359px]:px-1.5"
            />
          </div>
          <div className="min-w-0">
            <label htmlFor={toId} className="mb-1 block px-1 text-[11px] font-bold uppercase tracking-wider text-ink-3">
              To
            </label>
            <input
              id={toId}
              type="date"
              value={filter.to}
              min={filter.from || undefined}
              onChange={(e) => setDay("to", e.target.value)}
              className="h-11 w-full min-w-0 appearance-none rounded-xl border border-line bg-surface px-2.5 text-base text-ink outline-none focus:border-brand focus:ring-2 focus:ring-brand/20 max-[359px]:px-1.5"
            />
          </div>
          <p className="col-span-2 px-1 text-xs text-ink-3">By the day the clean is scheduled. Leave one side empty for &ldquo;from&rdquo; or &ldquo;until&rdquo;.</p>
        </div>
      )}
    </div>
  );
}
