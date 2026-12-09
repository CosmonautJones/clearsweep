"use client";

import clsx from "clsx";
import { useEffect, useMemo, useState } from "react";
import { RotateCcw, Save } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { NumField, Panel } from "./OwnerUI";
import { supabase } from "@/lib/supabase";
import { CONDITION_LABEL, errMsg, FLOORING_LABEL } from "@/lib/format";
import { MAX_DAYS_AHEAD, MIN_DAYS_AHEAD } from "@/lib/monthGrid";
import type { RateCard } from "@/lib/types";
import { isReviewLink } from "@/lib/thanks";

type Kind = "money" | "pct" | "int" | "mult" | "hours" | "miles" | "sqft" | "days";
interface FieldDef {
  /** Top-level key, or "flooring_pct.tile" / "condition_mult.heavy". */
  key: string;
  label: string;
  kind: Kind;
  hint?: string;
}

const FLOORS = Object.keys(FLOORING_LABEL) as (keyof typeof FLOORING_LABEL)[];
const CONDS = Object.keys(CONDITION_LABEL) as (keyof typeof CONDITION_LABEL)[];

const SERVICE_LIMIT = "max_service_miles";
const DAYS_AHEAD = "max_days_ahead";
const LATE_FEE = "late_cancel_fee";

export const RATE_GROUPS: { title: string; blurb?: string; fields: FieldDef[] }[] = [
  {
    title: "Base deep clean",
    blurb: "Price of a deep clean for the base home size.",
    fields: [
      { key: "deep_base", label: "Deep clean base", kind: "money" },
      { key: "base_sqft", label: "Base size", kind: "sqft" },
      { key: "base_bedrooms", label: "Base bedrooms", kind: "int" },
      { key: "base_bathrooms", label: "Base bathrooms", kind: "int" },
    ],
  },
  {
    title: "Size add-ons",
    fields: [
      { key: "per_100_sqft", label: "Per extra 100 sq ft", kind: "money" },
      { key: "extra_bedroom", label: "Per extra bedroom", kind: "money" },
      { key: "extra_bathroom", label: "Per extra bathroom", kind: "money" },
    ],
  },
  {
    title: "Flooring surcharge",
    blurb: "Added on top of the clean price for each floor type in the home.",
    fields: FLOORS.map((f) => ({ key: `flooring_pct.${f}`, label: FLOORING_LABEL[f], kind: "pct" as const })),
  },
  {
    title: "Condition multipliers",
    blurb: "1.00× = no change. Heavy buildup takes longer.",
    fields: CONDS.map((c) => ({ key: `condition_mult.${c}`, label: CONDITION_LABEL[c], kind: "mult" as const })),
  },
  {
    title: "Service tiers",
    fields: [
      { key: "move_out_mult", label: "Move-in/out vs deep", kind: "mult", hint: "e.g. 1.25× deep price" },
      { key: "maintenance_ratio", label: "Maintenance vs deep", kind: "pct", hint: "Maintenance clean as % of deep" },
    ],
  },
  {
    title: "Labor",
    fields: [{ key: "sqft_per_labor_hour", label: "Sq ft cleaned per labor hour", kind: "sqft", hint: "Drives time estimates" }],
  },
  {
    title: "Travel",
    blurb: "Hubs can override the free radius on the Hubs tab.",
    fields: [
      { key: "travel_free_miles", label: "Free radius (default)", kind: "miles" },
      { key: "travel_per_mile", label: "Fee per mile beyond", kind: "money" },
      { key: "travel_cleaner_share", label: "Cleaner's share of travel", kind: "pct" },
      { key: SERVICE_LIMIT, label: "Service area limit (miles)", kind: "miles", hint: "Farthest home you'll take, from the nearest hub" },
    ],
  },
  {
    title: "Policies",
    fields: [
      { key: "deposit_pct", label: "Deposit at booking", kind: "pct" },
      { key: "cancel_free_hours", label: "Free cancellation until", kind: "hours", hint: "Hours before the clean" },
      { key: LATE_FEE, label: "Late-cancellation fee", kind: "money", hint: "Inside that window. A kept deposit counts toward it; never more than the clean." },
      { key: "rush_hours", label: "Rush if booked within", kind: "hours" },
      { key: "rush_pct", label: "Rush surcharge", kind: "pct" },
      { key: "auto_approve_hours", label: "Walk-through auto-approves after", kind: "hours" },
      { key: DAYS_AHEAD, label: "Days ahead customers can book", kind: "days", hint: `${MIN_DAYS_AHEAD} to ${MAX_DAYS_AHEAD} days. The calendar stops there.` },
    ],
  },
  {
    title: "Cleaner pay",
    fields: [{ key: "cleaner_pay_pct", label: "Cleaner pay (of clean + rush)", kind: "pct" }],
  },
];

const INT_KEYS = new Set(["base_sqft", "base_bedrooms", "base_bathrooms", "sqft_per_labor_hour", "cancel_free_hours", "rush_hours", "auto_approve_hours", DAYS_AHEAD]);

function getVal(rate: RateCard, key: string): number {
  const [a, b] = key.split(".");
  const v = (rate as unknown as Record<string, unknown>)[a];
  return b ? ((v as Record<string, number>)[b] ?? 0) : (v as number);
}
const round = (n: number, d: number) => Math.round(n * 10 ** d) / 10 ** d;
const toInput = (v: number, kind: Kind) => String(kind === "pct" ? round(v * 100, 1) : v);
const fromInput = (s: string, kind: Kind, key: string) => {
  const n = parseFloat(s);
  if (!Number.isFinite(n)) return NaN;
  // DB stores rates as numeric(5,3) → one decimal place of percent.
  const v = kind === "pct" ? round(n / 100, 3) : n;
  return INT_KEYS.has(key.split(".")[0]) ? Math.round(v) : v;
};
const AFFIX: Record<Kind, { prefix?: string; suffix?: string; step: number }> = {
  money: { prefix: "$", step: 1 },
  pct: { suffix: "%", step: 1 },
  int: { step: 1 },
  mult: { suffix: "×", step: 0.05 },
  hours: { suffix: "hrs", step: 1 },
  miles: { suffix: "mi", step: 1 },
  sqft: { suffix: "sq ft", step: 50 },
  days: { suffix: "days", step: 1 },
};

function draftFrom(rate: RateCard, fields: FieldDef[]) {
  return Object.fromEntries(fields.map((f) => [f.key, toInput(getVal(rate, f.key), f.kind)]));
}

/** Keep an edit tied to the version the owner started with. */
export function RateCardForm({ rate, onSaved, onDirty }: { rate: RateCard; onSaved: () => Promise<void>; onDirty: (d: boolean) => void }) {
  // The service-area limit and the booking horizon only exist once the database has their columns.
  const hasLimit = rate.max_service_miles != null;
  const hasDaysAhead = rate.max_days_ahead != null;
  const hasLateFee = rate.late_cancel_fee != null;
  const groups = useMemo(() => {
    // Hidden (and not sent) until the column exists.
    const present: Record<string, boolean> = { [SERVICE_LIMIT]: hasLimit, [DAYS_AHEAD]: hasDaysAhead, [LATE_FEE]: hasLateFee };
    return RATE_GROUPS.map((g) => ({ ...g, fields: g.fields.filter((f) => present[f.key] !== false) }));
  }, [hasLimit, hasDaysAhead, hasLateFee]);
  const ALL_FIELDS = useMemo(() => groups.flatMap((g) => g.fields), [groups]);
  const base = useMemo(() => draftFrom(rate, ALL_FIELDS), [rate, ALL_FIELDS]);
  const [edit, setEdit] = useState<{ original: typeof base; values: typeof base; version: string } | null>(null);
  const draft = edit?.values ?? base;
  const original = edit?.original ?? base;
  const stale = !!edit && edit.version !== rate.updated_at;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);

  // Live rate-card change from elsewhere (another owner tab) → refresh untouched form.
  // Compare parsed numbers so "450" vs "450.0" isn't a change.
  const dirtyKeys = ALL_FIELDS.filter((f) => {
    const d = fromInput(draft[f.key] ?? "", f.kind, f.key);
    return !(d === fromInput(original[f.key], f.kind, f.key));
  }).map((f) => f.key);
  const dirty = dirtyKeys.length > 0;
  useEffect(() => onDirty(dirty), [dirty, onDirty]);
  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  const invalid = new Set(
    ALL_FIELDS.filter((f) => {
      const v = fromInput(draft[f.key], f.kind, f.key);
      if (!Number.isFinite(v) || v < 0) return true;
      if (f.kind === "mult" && v <= 0) return true;
      if (f.key === "sqft_per_labor_hour" && v <= 0) return true;
      if (f.key === SERVICE_LIMIT && (v < 1 || v > 500)) return true;
      if (f.key === LATE_FEE && v > 500) return true;
      // Whole days only: the typed value itself must be a whole number, not one we rounded.
      if (f.key === DAYS_AHEAD && (v < MIN_DAYS_AHEAD || v > MAX_DAYS_AHEAD || !/^\s*\d+\s*$/.test(draft[f.key] ?? ""))) return true;
      if (f.kind === "pct" && (f.key === "deposit_pct" || f.key === "cleaner_pay_pct" || f.key === "travel_cleaner_share") && v > 1) return true;
      return false;
    }).map((f) => f.key),
  );

  const save = async () => {
    if (!edit || stale) return;
    if (invalid.size) {
      const names = ALL_FIELDS.filter((f) => invalid.has(f.key)).map((f) => f.label);
      setError(`Fix the highlighted ${names.length === 1 ? "field" : "fields"} first: ${names.slice(0, 3).join(", ")}${names.length > 3 ? "…" : ""}`);
      return;
    }
    setSaving(true);
    setError(null);
    const p: Record<string, unknown> = {};
    for (const f of ALL_FIELDS) {
      const v = fromInput(draft[f.key], f.kind, f.key);
      const [a, b] = f.key.split(".");
      if (b) p[a] = { ...((p[a] as Record<string, number>) ?? {}), [b]: v };
      else p[a] = v;
    }
    try {
      const { error: e } = await supabase().rpc("save_rate_card", { p, p_expected_updated_at: edit.version });
      if (e) {
        if (e.code === "CS003") await onSaved();
        throw e;
      }
      await onSaved();
      setEdit(null);
      setSavedAt(Date.now());
    } catch (e) {
      setError(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-3">
      {groups.map((g) => (
        <Panel key={g.title} title={g.title}>
          {g.blurb && <p className="-mt-2 mb-3 text-xs text-ink-3">{g.blurb}</p>}
          <div className="grid grid-cols-2 gap-3">
            {g.fields.map((f) => (
              <NumField
                key={f.key}
                label={f.label}
                hint={f.hint}
                value={draft[f.key] ?? ""}
                onChange={(v) => {
                  if (saving) return;
                  setEdit(current => ({
                    original: current?.original ?? base,
                    version: current?.version ?? rate.updated_at,
                    values: { ...(current?.values ?? base), [f.key]: v },
                  }));
                }}
                prefix={AFFIX[f.kind].prefix}
                suffix={AFFIX[f.kind].suffix}
                step={AFFIX[f.kind].step}
                invalid={invalid.has(f.key)}
                className={dirtyKeys.includes(f.key) ? "[&_div]:bg-brand-soft/40" : undefined}
              />
            ))}
          </div>
        </Panel>
      ))}

      {dirty || stale || saving || error ? (
        // Only pinned while there is something to save, so it never sits over the fields otherwise.
        <div className="sticky bottom-[calc(5rem+env(safe-area-inset-bottom))] z-[400] rounded-2xl border border-line bg-card/95 p-2.5 shadow-2xl backdrop-blur">
          <ErrorNote>{stale ? "Another session updated the rates. Use the latest rates to review and reapply your edits." : error}</ErrorNote>
          <div className={clsx("flex items-center gap-2", error && "mt-2")}>
            <p className="min-w-0 flex-1 truncate text-xs font-semibold text-ink-2">
              {dirty ? (
                <>
                  {dirtyKeys.length} unsaved<span className="max-[379px]:hidden"> change{dirtyKeys.length === 1 ? "" : "s"}</span>
                </>
              ) : (
                "Not saved"
              )}
            </p>
            <Button
              variant="secondary"
              size="sm"
              className="shrink-0 max-[379px]:px-3"
              disabled={(!dirty && !stale) || saving}
              onClick={() => { setEdit(null); setError(null); }}
              aria-label={stale ? "Use latest rates" : "Undo changes"}
            >
              <RotateCcw className="h-4 w-4" />
              <span className={stale ? "" : "max-[379px]:hidden"}>{stale ? "Use latest" : "Undo"}</span>
            </Button>
            <Button size="sm" className="shrink-0 whitespace-nowrap" loading={saving} disabled={!dirty || stale} onClick={save}>
              <Save className="h-4 w-4" /> Save rates
            </Button>
          </div>
        </div>
      ) : (
        <p className="truncate px-1 text-xs text-ink-3">
          {savedAt
            ? "Saved — new bookings use these rates"
            : `Last updated ${rate.updated_at ? new Date(rate.updated_at).toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : "—"}`}
        </p>
      )}
    </div>
  );
}

/** True for a link `update_rate_card` accepts: https, under 300 characters. Empty clears it. */

/**
 * 0.8: the Google review link customers are offered after they rate a clean (whatever their
 * rating: Google does not allow asking only happy customers). Saved on its own, like the rates.
 */
export function ReviewLinkForm({ rate, onSaved }: { rate: RateCard; onSaved: () => Promise<void> }) {
  const current = rate.review_link ?? "";
  const [value, setValue] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  if (rate.review_link === undefined) return null; // database without migration 22
  const draft = value ?? current;
  const dirty = draft.trim() !== current;
  const ok = isReviewLink(draft);

  const save = async () => {
    setSaving(true);
    setError(null);
    const { error: e } = await supabase().rpc("save_rate_card", { p: { review_link: draft.trim() }, p_expected_updated_at: rate.updated_at });
    setSaving(false);
    if (e) {
      if (e.code === "CS003") await onSaved();
      return setError(errMsg(e));
    }
    await onSaved();
    setValue(null);
    setSaved(true);
  };

  return (
    <Panel title="Google review link">
      <p className="-mt-2 mb-3 text-xs text-ink-3">
        After a customer rates a clean, they see a button to review BrightClean on Google. Leave empty to hide it. Ratings of 3 stars or
        fewer also reach you privately.
      </p>
      <label className="block">
        <span className="sr-only">Google review URL</span>
        <input
          type="url"
          inputMode="url"
          value={draft}
          placeholder="https://g.page/r/…/review"
          onChange={(e) => {
            setValue(e.target.value);
            setSaved(false);
          }}
          aria-invalid={!ok}
          className={clsx("w-full rounded-xl border bg-card p-3 text-sm", ok ? "border-line" : "border-danger")}
        />
      </label>
      {!ok && <p className="mt-1 text-xs text-danger">Use the full link, starting with https://</p>}
      <ErrorNote>{error}</ErrorNote>
      <div className="mt-2 flex items-center justify-end gap-2">
        {saved && !dirty && <span className="text-xs font-semibold text-emerald-700">Saved</span>}
        <Button size="sm" disabled={!dirty || !ok} loading={saving} onClick={save}>
          <Save className="h-4 w-4" /> Save link
        </Button>
      </div>
    </Panel>
  );
}
