"use client";

import { useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import { Building2, MapPin, Pencil, Plus, Trash2 } from "lucide-react";
import { JobMap } from "@/components/map/JobMap";
import { Button, EmptyState, ErrorNote, PageLoader } from "@/components/ui";
import { Sheet } from "@/components/ui/Sheet";
import { NumField, Panel, TextField, Toggle } from "@/components/owner/OwnerUI";
import { hubRadius, useHubs, useRateCard } from "@/components/owner/data";
import { supabase } from "@/lib/supabase";
import { errMsg, money } from "@/lib/format";
import { confirmHubOnDevice } from "@/lib/firstSteps";
import { AddressInput } from "@/components/AddressInput";
import { DEFAULT_CENTER } from "@/lib/geo";
import { IS_DEMO } from "@/lib/mode";
import { isNotSetUp } from "@/lib/ops";
import type { Hub } from "@/lib/types";

interface Draft {
  id: string | null;
  name: string;
  operator: string;
  address: string;
  radius: string;
  active: boolean;
  /** Preset coordinates (e.g. from the Overview insight); cleared once the address is edited. */
  coords: [number, number] | null;
}

const blank = (): Draft => ({ id: null, name: "", operator: "BrightClean", address: "", radius: "", active: true, coords: null });

export default function OwnerHubs() {
  const { hubs, error, loading, reload } = useHubs();
  const { rate } = useRateCard();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [toggling, setToggling] = useState<string | null>(null);
  const [listErr, setListErr] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [hubStats, setHubStats] = useState<Record<string, { jobs_count: number; completed_revenue: number }>>({});

  useEffect(() => {
    let alive = true;
    supabase()
      .rpc("owner_overview_insights", { p_from: null, p_to: null })
      .then(({ data, error: e }) => {
        if (!alive || e || !data || typeof data !== "object") return;
        const list = (data as { hub_stats?: { hub_id: string; jobs_count: number; completed_revenue: number }[] }).hub_stats;
        if (!Array.isArray(list)) return;
        setHubStats(
          Object.fromEntries(
            list.map((s) => [s.hub_id, { jobs_count: Number(s.jobs_count) || 0, completed_revenue: Number(s.completed_revenue) || 0 }]),
          ),
        );
      });
    return () => {
      alive = false;
    };
  }, [hubs]);

  // /owner/hubs?new=1&name=Brighton&lat=..&lng=.. (from the Overview "next hub" insight)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    if (q.get("new") !== "1") return;
    const lat = parseFloat(q.get("lat") ?? "");
    const lng = parseFloat(q.get("lng") ?? "");
    const name = q.get("name") ?? "";
    setDraft({
      ...blank(),
      name,
      address: name ? `Near ${name}, MI` : "",
      coords: Number.isFinite(lat) && Number.isFinite(lng) ? [lat, lng] : null,
    });
    window.history.replaceState(null, "", "/owner/hubs");
  }, []);

  const defaultRadius = rate?.travel_free_miles ?? 10;
  const activeHubs = useMemo(() => (hubs ?? []).filter((h) => h.active), [hubs]);
  const primary = activeHubs[0] ?? hubs?.[0] ?? null;
  const center: [number, number] = primary ? [primary.lat, primary.lng] : DEFAULT_CENTER;

  const pins = useMemo(
    () => (hubs ?? []).map((h) => ({ id: h.id, lat: h.lat, lng: h.lng, label: h.name, active: h.active })),
    [hubs],
  );
  const mapHubs = useMemo(
    () =>
      activeHubs.map((h) => ({
        lat: h.lat,
        lng: h.lng,
        label: h.name,
        freeRadiusMiles: hubRadius(h, rate),
      })),
    [activeHubs, rate],
  );

  const edit = (h: Hub) => {
    setFormErr(null);
    setDraft({
      id: h.id,
      name: h.name,
      operator: h.operator,
      address: h.address,
      radius: h.free_radius_miles == null ? "" : String(h.free_radius_miles),
      active: h.active,
      coords: [h.lat, h.lng],
    });
  };

  const save = async () => {
    if (!draft) return;
    if (!draft.name.trim()) {
      setFormErr("Give the hub a name");
      return;
    }
    if (!draft.coords) {
      setFormErr(draft.address.trim() ? "Choose the hub's address from the suggestions" : "Enter an address");
      return;
    }
    const r = draft.radius.trim() === "" ? null : parseFloat(draft.radius);
    if (r != null && (!Number.isFinite(r) || r < 0)) {
      setFormErr("Free radius must be a positive number (or blank for the default)");
      return;
    }
    const [lat, lng] = draft.coords;
    setSaving(true);
    setFormErr(null);
    try {
      const { error: e } = await supabase().rpc("upsert_hub", {
        p_id: draft.id,
        p_name: draft.name.trim(),
        p_operator: draft.operator.trim(),
        p_address: draft.address.trim(),
        p_lat: lat,
        p_lng: lng,
        p_free_radius_miles: r,
        p_active: draft.active,
      });
      if (e) throw e;
      // Saving a hub is as good as checking its address: the overview's first-steps row goes away.
      confirmHubOnDevice((await supabase().auth.getSession()).data.session?.user.id);
      setDraft(null);
      reload();
    } catch (e) {
      setFormErr(errMsg(e));
    } finally {
      setSaving(false);
    }
  };

  const setActive = async (h: Hub, active: boolean) => {
    setToggling(h.id);
    setListErr(null);
    try {
      const { error: e } = await supabase().rpc("upsert_hub", {
        p_id: h.id,
        p_name: h.name,
        p_operator: h.operator,
        p_address: h.address,
        p_lat: h.lat,
        p_lng: h.lng,
        p_free_radius_miles: h.free_radius_miles,
        p_active: active,
      });
      if (e) throw e;
      reload();
    } catch (e) {
      setListErr(errMsg(e));
    } finally {
      setToggling(null);
    }
  };

  const removeHub = async (id: string) => {
    setDeleting(true);
    setFormErr(null);
    const { error: e } = await supabase().rpc("owner_delete_hub", { p_hub_id: id });
    setDeleting(false);
    if (e) {
      setFormErr(isNotSetUp(e) ? "Pause this hub instead." : errMsg(e));
      return;
    }
    setDraft(null);
    reload();
  };

  if (loading) return <PageLoader />;

  return (
    <div className="space-y-4">
      <div className="flex items-end justify-between gap-3 pt-1">
        <div className="min-w-0">
          <p className="text-xs font-bold uppercase tracking-wider text-brand">BrightClean · Owner</p>
          <h1 className="text-[26px] font-black leading-tight tracking-tight">Hubs</h1>
          <p className="text-sm text-ink-3">Jobs price travel from the nearest active hub.</p>
        </div>
        <Button
          className="shrink-0 whitespace-nowrap"
          size="sm"
          onClick={() => {
            setFormErr(null);
            setDraft(blank());
          }}
        >
          <Plus className="h-4 w-4" /> Add hub
        </Button>
      </div>

      <ErrorNote>{error ?? listErr}</ErrorNote>

      <Panel className="overflow-hidden p-0!">
        <JobMap
          center={center}
          radiusMiles={hubRadius(primary, rate)}
          hubs={mapHubs}
          pins={pins}
          selectedId={sel}
          onSelect={(id) => setSel((s) => (s === id ? null : id))}
          homeLabel={primary ? `the ${primary.name} hub` : "the map's center"}
          className="h-64 md:h-80"
        />
        <p className="px-4 py-2.5 text-xs text-ink-3">
          Circles show each active hub&apos;s free-travel radius. Solid tags are active hubs.
        </p>
      </Panel>

      {!hubs?.length ? (
        <EmptyState
          icon={<Building2 className="h-10 w-10" />}
          title="No hubs yet"
          body="Add your first hub so quotes can price travel."
          action={
            <Button size="sm" onClick={() => setDraft(blank())}>
              <Plus className="h-4 w-4" /> Add hub
            </Button>
          }
        />
      ) : (
        <ul className="space-y-2.5">
          {hubs.map((h) => (
            <li
              key={h.id}
              className={clsx(
                "rounded-2xl border bg-card p-4 shadow-card transition",
                sel === h.id ? "border-brand" : "border-line/60",
                !h.active && "opacity-70",
              )}
            >
              <div className="flex items-start gap-3">
                <span
                  className={clsx(
                    "flex h-10 w-10 shrink-0 items-center justify-center rounded-xl",
                    h.active ? "bg-brand text-white" : "bg-surface-2 text-ink-3",
                  )}
                >
                  <Building2 className="h-5 w-5" />
                </span>
                <button className="min-w-0 flex-1 text-left" onClick={() => setSel(h.id)}>
                  <p className="font-extrabold">{h.name}</p>
                  <p className="text-xs font-semibold text-ink-2">{h.operator || "—"}</p>
                  <p className="mt-0.5 flex items-center gap-1 truncate text-xs text-ink-3">
                    <MapPin className="h-3 w-3 shrink-0" /> {h.address || `${h.lat.toFixed(4)}, ${h.lng.toFixed(4)}`}
                  </p>
                  <p className="mt-1.5 inline-block rounded-lg bg-surface-2 px-2 py-0.5 text-[11px] font-bold text-ink-2">
                    {h.free_radius_miles != null
                      ? `${h.free_radius_miles} mi free radius`
                      : `Uses rate card default (${defaultRadius} mi)`}
                  </p>
                  {hubStats[h.id] && (
                    <p className="mt-1 text-xs text-ink-3">
                      {hubStats[h.id].jobs_count} job{hubStats[h.id].jobs_count === 1 ? "" : "s"} · {money(hubStats[h.id].completed_revenue)} completed
                    </p>
                  )}
                </button>
                <div className="flex flex-col items-end gap-2">
                  <Toggle on={h.active} disabled={toggling === h.id} onChange={(v) => setActive(h, v)} label={`${h.name} active`} />
                  <span className="text-[11px] font-semibold text-ink-3">{h.active ? "Active" : "Paused"}</span>
                  <button onClick={() => edit(h)} className="flex items-center gap-1 text-xs font-bold text-brand">
                    <Pencil className="h-3.5 w-3.5" /> Edit
                  </button>
                </div>
              </div>
            </li>
          ))}
        </ul>
      )}

      <Sheet
        open={!!draft}
        onClose={() => !(saving || deleting) && setDraft(null)}
        disableClose={saving || deleting}
        title={draft?.id ? "Edit hub" : "New hub"}
        footer={
          <div className="space-y-2">
            <Button size="lg" full loading={saving} disabled={deleting} onClick={save}>
              {draft?.id ? "Save hub" : "Add hub"}
            </Button>
            {draft?.id && (hubs?.length ?? 0) > 1 && (
              <Button
                variant="secondary"
                size="sm"
                full
                loading={deleting}
                disabled={saving}
                className="text-danger!"
                onClick={() => removeHub(draft.id!)}
              >
                <Trash2 className="h-4 w-4" /> Delete hub
              </Button>
            )}
          </div>
        }
      >
        {draft && (
          <div className="space-y-3">
            <TextField label="Hub name" value={draft.name} placeholder="e.g. Brighton" onChange={(v) => setDraft({ ...draft, name: v })} />
            <TextField
              label="Operator"
              value={draft.operator}
              placeholder="Who runs it (e.g. BrightClean or a partner crew)"
              onChange={(v) => setDraft({ ...draft, operator: v })}
            />
            <AddressInput
              label="Address"
              value={draft.address}
              resolved={!!draft.coords}
              placeholder="Street, city"
              onChange={(address, place) => setDraft((d) => (d ? { ...d, address, coords: place ? [place.lat, place.lng] : null } : d))}
              hint={
                draft.coords
                  ? `Pinned at ${draft.coords[0].toFixed(4)}, ${draft.coords[1].toFixed(4)} — edit the address to re-locate`
                  : IS_DEMO
                    ? "Located with the demo geocoder as you type"
                    : "Start typing, then choose the address from the list"
              }
            />
            <NumField
              label="Free radius"
              value={draft.radius}
              onChange={(v) => setDraft({ ...draft, radius: v })}
              suffix="mi"
              step={1}
              hint={`Leave blank to use the rate card default (${defaultRadius} mi)`}
            />
            <div className="flex items-center justify-between rounded-xl bg-surface-2 px-3 py-2.5">
              <span className="text-sm font-semibold">Active — quotes can use this hub</span>
              <Toggle on={draft.active} onChange={(v) => setDraft({ ...draft, active: v })} label="Hub active" />
            </div>
            <ErrorNote>{formErr}</ErrorNote>
          </div>
        )}
      </Sheet>
    </div>
  );
}
