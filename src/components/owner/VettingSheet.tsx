"use client";

import { useEffect, useId, useState } from "react";
import { BadgeCheck, FileCheck, IdCard, ShieldCheck } from "lucide-react";
import { Button, ErrorNote } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { Toggle } from "@/components/owner/OwnerUI";
import { opsRpc } from "@/components/ops/rpc";
import { VETTING_NOTE_MAX, parseVetting } from "@/lib/firstSteps";
import { opsErrorMessage } from "@/lib/ops";
import type { CrewMember, CrewVetting } from "@/lib/types";

const CHECKS = [
  { key: "id_checked", icon: IdCard, title: "ID checked", body: "You have seen their government photo ID." },
  { key: "background_checked", icon: FileCheck, title: "Background checked", body: "A background check came back clear." },
  { key: "insured", icon: ShieldCheck, title: "Insured", body: "They are covered by your policy or their own." },
] as const;
type CheckKey = (typeof CHECKS)[number]["key"];

const savedOn = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : null;

/**
 * The owner's checklist for one cleaner: three switches and a private note, saved together with
 * `owner_set_crew_vetting`. Customers only ever see which checks are on, never the note.
 */
export function VettingSheet({
  member,
  required,
  onClose,
  onSaved,
}: {
  member: CrewMember | null;
  /** The "require checks" switch is on: say what un-ticking a check means. */
  required: boolean;
  onClose: () => void;
  onSaved: (id: string, vetting: CrewVetting) => void;
}) {
  const noteId = useId();
  const [checks, setChecks] = useState<Record<CheckKey, boolean>>({ id_checked: false, background_checked: false, insured: false });
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const id = member?.id;
  useEffect(() => {
    if (!member) return;
    const v = member.vetting;
    setChecks({ id_checked: !!v?.id_checked, background_checked: !!v?.background_checked, insured: !!v?.insured });
    setNote(v?.note ?? "");
    setError(null);
    // Only when another cleaner's sheet opens: a refresh of the list mustn't undo a half-made edit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const v = member?.vetting;
  const dirty =
    !!member && (CHECKS.some((c) => checks[c.key] !== !!v?.[c.key]) || note.trim() !== (v?.note ?? "").trim());
  const cleared = checks.id_checked && checks.background_checked;
  const first = (member?.full_name ?? "").split(" · ")[0].trim().split(/\s+/)[0] || "This cleaner";

  const save = async () => {
    if (!member) return;
    setBusy(true);
    setError(null);
    const { data, error: e } = await opsRpc("owner_set_crew_vetting", {
      p_crew_id: member.id,
      p_id_checked: checks.id_checked,
      p_background_checked: checks.background_checked,
      p_insured: checks.insured,
      p_note: note.trim() || null,
    });
    setBusy(false);
    if (e) return setError(opsErrorMessage(e));
    onSaved(member.id, parseVetting(data) ?? { ...checks, note: note.trim() || null, checked_at: new Date().toISOString(), cleared });
    onClose();
  };

  return (
    <Sheet
      open={!!member}
      onClose={busy ? () => {} : onClose}
      title={member ? `Checks for ${member.full_name.split(" · ")[0]}` : undefined}
      footer={
        <Button size="lg" full loading={busy} disabled={!dirty} onClick={save}>
          {dirty ? "Save checks" : "No changes"}
        </Button>
      }
    >
      <div className="space-y-4">
        <ul className="divide-y divide-line/70 rounded-2xl border border-line">
          {CHECKS.map((c) => {
            const Icon = c.icon;
            return (
              <li key={c.key} className="flex items-center gap-3 px-3.5 py-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-surface-2 text-ink-2">
                  <Icon className="h-5 w-5" />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block font-bold leading-snug">{c.title}</span>
                  <span className="block text-xs text-ink-3">{c.body}</span>
                </span>
                <Toggle label={c.title} on={checks[c.key]} disabled={busy} onChange={(on) => setChecks((s) => ({ ...s, [c.key]: on }))} />
              </li>
            );
          })}
        </ul>

        <p
          className={
            cleared
              ? "flex items-start gap-2 rounded-xl bg-emerald-50 px-3 py-2.5 text-sm text-emerald-900"
              : "flex items-start gap-2 rounded-xl bg-surface-2 px-3 py-2.5 text-sm text-ink-2"
          }
        >
          <BadgeCheck className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {cleared
              ? `Customers see “ID checked · Background checked${checks.insured ? " · Insured" : ""}” next to ${first} on their clean.`
              : required
                ? `${first} can't accept or be assigned new cleans until ID and background are both on file. Cleans they already hold stay with them.`
                : "Customers only see the checks that are switched on."}
          </span>
        </p>

        <div>
          <label htmlFor={noteId} className="mb-1.5 flex items-baseline justify-between gap-2 text-sm font-extrabold">
            Private note
            <span className="text-xs font-medium text-ink-3">
              {note.length}/{VETTING_NOTE_MAX}
            </span>
          </label>
          <textarea
            id={noteId}
            rows={3}
            maxLength={VETTING_NOTE_MAX}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            disabled={busy}
            placeholder="Where the paperwork is, renewal dates…"
            className="w-full rounded-xl border border-line bg-white px-3.5 py-2.5 text-base text-ink outline-none placeholder:text-ink-3/70 focus:border-brand focus:ring-2 focus:ring-brand/20 disabled:bg-surface-2"
          />
          <p className="mt-1 text-xs text-ink-3">Only you can read this.{savedOn(v?.checked_at ?? null) ? ` Last saved ${savedOn(v?.checked_at ?? null)}.` : ""}</p>
        </div>

        <ErrorNote>{error}</ErrorNote>
      </div>
    </Sheet>
  );
}
