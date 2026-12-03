"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import { Circle, MapContainer, Marker, TileLayer, useMap, useMapEvents } from "react-leaflet";
import type { JobMapProps, MapHub, MapPin } from "./JobMap";
import { LiveDot, MapControls } from "./MapControls";
import { useLiveLocation } from "./useLiveLocation";
import "./map.css";

const METERS_PER_MILE = 1609.344;

// CARTO basemaps now require an API key; use standard OSM tiles, softened via CSS (globals.css; dark variant in map.css).
const TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
const TILE_ATTRIBUTION =
  '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

// divIcons only (no default marker PNGs → no broken-icon issue under bundlers).
const baseIcon = L.divIcon({
  className: "",
  iconSize: [24, 24],
  iconAnchor: [12, 12],
  html: `<span class="relative flex h-6 w-6 items-center justify-center">
    <span class="absolute inline-flex h-full w-full animate-ping rounded-full bg-brand opacity-50"></span>
    <span class="relative inline-flex h-4 w-4 rounded-full border-[3px] border-white bg-brand shadow-md"></span>
  </span>`,
});

function hubIcon(label: string) {
  return L.divIcon({
    className: "",
    iconSize: [140, 46],
    iconAnchor: [70, 18],
    html: `<div class="flex flex-col items-center">
      <span class="flex h-9 w-9 items-center justify-center rounded-xl border-2 border-white bg-emerald-600 text-white shadow-lg">
        <svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M10 21v-6h4v6"/></svg>
      </span>
      <span class="mt-0.5 max-w-[140px] truncate rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-bold text-white">${esc(label)}</span>
    </div>`,
  });
}

type Offset = [number, number];
/** Price-tag pin. `off` shifts the tag away from its true spot (decluttering); a dot + leader line marks the real location. */
function priceIcon(label: string, selected: boolean, active: boolean, dark: boolean, off: Offset = [0, 0]) {
  const idle = dark ? "bg-white text-ink border-ink border-2" : "bg-white text-ink border-line";
  const tone = selected
    ? `bg-brand text-white ${dark ? "border-white border-2" : "border-brand"} scale-110`
    : active
      ? "bg-ink text-white border-white border-2"
      : idle;
  const tail = selected ? "bg-brand border-brand" : active ? "bg-ink border-ink" : dark ? "bg-white border-ink" : "bg-white border-line";
  const [dx, dy] = off;
  const moved = dx !== 0 || dy !== 0;
  const lead = moved
    ? `<svg class="pointer-events-none absolute left-0 top-0 overflow-visible" width="80" height="40" aria-hidden="true">
        <line x1="40" y1="40" x2="${40 + dx}" y2="${34 + dy}" class="${dark ? "stroke-white" : "stroke-ink"}" stroke-width="1.5" stroke-opacity="0.8" />
        <circle cx="40" cy="40" r="3.5" class="${dark ? "fill-white" : "fill-ink"}" />
      </svg>`
    : "";
  return L.divIcon({
    className: "",
    iconSize: [80, 40],
    iconAnchor: [40, 40],
    html: `<div class="relative h-full w-full">${lead}<div class="flex h-full w-full items-end justify-center pb-1.5" style="transform:translate(${dx}px,${dy}px)">
      <div class="relative origin-bottom whitespace-nowrap rounded-full border px-2.5 py-1 text-[13px] font-extrabold leading-none shadow-lg transition-transform ${tone}">
        ${esc(label)}
        <span class="absolute -bottom-[5px] left-1/2 h-2.5 w-2.5 -translate-x-1/2 rotate-45 border-b border-r ${tail}"></span>
      </div>
    </div></div>`,
  });
}

/**
 * Greedy label declutter in screen space: selected pin first, then the active job, then the rest.
 * A tag that would collide with an already-placed tag (or a hub/base marker) is nudged up/sideways.
 */
function useDeclutter(pins: MapPin[], selectedId: string | null | undefined, hubs: MapHub[], center: [number, number]) {
  const map = useMap();
  const [offsets, setOffsets] = useState<Record<string, Offset>>({});
  const run = useCallback(() => {
    const boxes: [number, number, number, number][] = [];
    const hit = (b: [number, number, number, number]) =>
      boxes.some((o) => b[0] < o[2] && b[2] > o[0] && b[1] < o[3] && b[3] > o[1]);
    for (const h of hubs) {
      const p = map.latLngToContainerPoint([h.lat, h.lng]);
      boxes.push([p.x - 18, p.y - 18, p.x + 18, p.y + 34]);
    }
    const c = map.latLngToContainerPoint(center);
    boxes.push([c.x - 8, c.y - 8, c.x + 8, c.y + 8]);
    const order = [...pins].sort((a, b) => rank(a) - rank(b));
    function rank(p: MapPin) {
      return p.id === selectedId ? 0 : p.active ? 1 : 2;
    }
    const out: Record<string, Offset> = {};
    for (const pin of order) {
      const pt = map.latLngToContainerPoint([pin.lat, pin.lng]);
      const w = 22 + pin.label.length * 8;
      const tries: Offset[] = [
        [0, 0],
        [0, -30],
        [-(w / 2 + 14), -12],
        [w / 2 + 14, -12],
        [0, -60],
      ];
      let pick: Offset = tries[0];
      for (const t of tries) {
        const b: [number, number, number, number] = [pt.x + t[0] - w / 2, pt.y + t[1] - 32, pt.x + t[0] + w / 2, pt.y + t[1] - 6];
        if (!hit(b)) {
          pick = t;
          break;
        }
      }
      boxes.push([pt.x + pick[0] - w / 2, pt.y + pick[1] - 32, pt.x + pick[0] + w / 2, pt.y + pick[1] - 6]);
      out[pin.id] = pick;
    }
    setOffsets((prev) => (JSON.stringify(prev) === JSON.stringify(out) ? prev : out));
  }, [map, pins, selectedId, hubs, center]);
  useEffect(() => {
    run();
  }, [run]);
  useMapEvents({ zoomend: run, moveend: run, resize: run });
  return offsets;
}

/**
 * Fit the view to the crew base + job pins (so nearby pins don't pile up at a
 * 25-mile zoom). With no pins, fit the whole radius circle.
 */
const NEAR_MILES = 12;

function FitRadius({
  center,
  radiusMiles,
  pins,
  selectedId,
  insetTop,
  insetBottom,
  follow,
  nonce,
  programmaticUntil,
}: {
  center: [number, number];
  radiusMiles: number;
  pins: MapPin[];
  selectedId?: string | null;
  insetTop: number;
  insetBottom: number;
  /** Off once the user has panned / zoomed: new jobs then no longer yank the view away from where they are looking. */
  follow: boolean;
  /** Bumped by "Show everything" to re-frame even when nothing else changed. */
  nonce: number;
  programmaticUntil: React.MutableRefObject<number>;
}) {
  const map = useMap();
  const [lat, lng] = center;
  // Frame the base + the selected / active pins + anything nearby (this also keeps the selected pin on screen; a separate
  // panInside raced the animated fit and could shove edge pins out of view). A single far-off offer (e.g. 21 mi away)
  // no longer zooms the whole radar out to county level; selecting it re-frames to include it.
  const key = pins
    .filter((p) => p.id === selectedId || p.active || L.latLng(lat, lng).distanceTo([p.lat, p.lng]) <= NEAR_MILES * METERS_PER_MILE)
    .map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`)
    .sort()
    .join("|");
  useEffect(() => {
    if (!follow) return;
    programmaticUntil.current = Date.now() + 300;
    const pts = key ? key.split("|").map((s) => s.split(",").map(Number) as [number, number]) : [];
    // Horizontal padding > half a price tag (~40px) so edge pins are never clipped by the map frame.
    const opts = { paddingTopLeft: [48, 36 + insetTop] as L.PointTuple, paddingBottomRight: [48, 16 + insetBottom] as L.PointTuple };
    if (pts.length) {
      const b = L.latLngBounds([[lat, lng], ...pts]);
      map.fitBounds(b.pad(0.12), { ...opts, maxZoom: 13, animate: false });
    } else {
      map.fitBounds(L.latLng(lat, lng).toBounds(radiusMiles * METERS_PER_MILE * 2), {
        paddingTopLeft: [12, 12 + insetTop],
        paddingBottomRight: [12, 12 + insetBottom],
        animate: false,
      });
    }
  }, [map, lat, lng, radiusMiles, key, insetTop, insetBottom, follow, nonce, programmaticUntil]);
  return null;
}

/** While the user is driving the map, a newly selected pin (card swipe) is slid into view instead of re-framing everything. */
function KeepSelectedInView({
  pin,
  follow,
  insetTop,
  insetBottom,
  programmaticUntil,
}: {
  pin: MapPin | undefined;
  follow: boolean;
  insetTop: number;
  insetBottom: number;
  programmaticUntil: React.MutableRefObject<number>;
}) {
  const map = useMap();
  const lat = pin?.lat;
  const lng = pin?.lng;
  // Read the rest through a ref: this must fire only when the selection moves, never just because the user started dragging.
  const opts = useRef({ follow, insetTop, insetBottom });
  opts.current = { follow, insetTop, insetBottom };
  useEffect(() => {
    const o = opts.current;
    if (o.follow || lat == null || lng == null) return;
    programmaticUntil.current = Date.now() + 1000;
    map.panInside([lat, lng], { paddingTopLeft: [56, 56 + o.insetTop], paddingBottomRight: [72, 24 + o.insetBottom] });
  }, [map, lat, lng, programmaticUntil]);
  return null;
}

function PinMarker({
  id,
  lat,
  lng,
  label,
  selected,
  active,
  dark,
  offset,
  onSelect,
}: {
  id: string;
  lat: number;
  lng: number;
  label: string;
  selected: boolean;
  active: boolean;
  dark: boolean;
  offset?: Offset;
  onSelect?: (id: string) => void;
}) {
  const dx = offset?.[0] ?? 0;
  const dy = offset?.[1] ?? 0;
  const icon = useMemo(() => priceIcon(label, selected, active, dark, [dx, dy]), [label, selected, active, dark, dx, dy]);
  const handlers = useMemo(() => ({ click: () => onSelect?.(id) }), [onSelect, id]);
  return (
    <Marker
      position={[lat, lng]}
      icon={icon}
      zIndexOffset={selected ? 1000 : active ? 500 : 0}
      eventHandlers={handlers}
      keyboard
      title={label}
    />
  );
}

function HubMarker({ hub }: { hub: MapHub }) {
  const icon = useMemo(() => hubIcon(hub.label), [hub.label]);
  return (
    <>
      {hub.freeRadiusMiles != null && hub.freeRadiusMiles > 0 && (
        <Circle
          center={[hub.lat, hub.lng]}
          radius={hub.freeRadiusMiles * METERS_PER_MILE}
          pathOptions={{ className: "cs-hub-ring", weight: 1.5, opacity: 0.7, fillOpacity: 0.04 }}
          interactive={false}
        />
      )}
      <Marker position={[hub.lat, hub.lng]} icon={icon} interactive={false} zIndexOffset={-50} title={hub.label} />
    </>
  );
}

export default function LeafletMap({
  center,
  radiusMiles,
  pins,
  selectedId,
  onSelect,
  dark = false,
  hubs = [],
  insetTop = 0,
  insetBottom = 0,
  homeLabel = "the map's center",
  controlsBottom,
}: Omit<JobMapProps, "className">) {
  const live = useLiveLocation();
  const [follow, setFollow] = useState(true);
  const [nonce, setNonce] = useState(0);
  const programmaticUntil = useRef(0);
  const onUserMove = useCallback(() => setFollow(false), []);
  const onOverview = useCallback(() => {
    setFollow(true);
    setNonce((n) => n + 1);
  }, []);
  const selectedPin = pins.find((p) => p.id === selectedId);
  return (
    <MapContainer
      center={center}
      zoom={11}
      zoomControl={false}
      zoomAnimation={false}
      scrollWheelZoom={false}
      attributionControl
      className="h-full w-full"
      style={{ height: "100%", width: "100%" }}
    >
      <TileLayer url={TILE_URL} attribution={TILE_ATTRIBUTION} maxZoom={19} className="cs-tiles" />
      <Circle
        center={center}
        radius={radiusMiles * METERS_PER_MILE}
        pathOptions={{ className: "cs-radius", weight: 1.5, opacity: 0.6, fillOpacity: 0.07 }}
        interactive={false}
      />
      {hubs.map((h) => (
        <HubMarker key={`${h.lat},${h.lng},${h.label}`} hub={h} />
      ))}
      <Marker position={center} icon={baseIcon} interactive={false} zIndexOffset={-100} title={homeLabel} />
      <Pins pins={pins} selectedId={selectedId} hubs={hubs} center={center} dark={dark} onSelect={onSelect} />
      {live.pos && <LiveDot pos={live.pos} />}
      <FitRadius
        center={center}
        radiusMiles={radiusMiles}
        pins={pins}
        selectedId={selectedId}
        insetTop={insetTop}
        insetBottom={insetBottom}
        follow={follow}
        nonce={nonce}
        programmaticUntil={programmaticUntil}
      />
      <KeepSelectedInView pin={selectedPin} follow={follow} insetTop={insetTop} insetBottom={insetBottom} programmaticUntil={programmaticUntil} />
      <MapControls
        home={center}
        homeLabel={homeLabel}
        live={live}
        follow={follow}
        onUserMove={onUserMove}
        onOverview={onOverview}
        programmaticUntil={programmaticUntil}
        insetTop={insetTop}
        bottom={controlsBottom ?? insetBottom + 12}
        dark={dark}
      />
    </MapContainer>
  );
}

function Pins({
  pins,
  selectedId,
  hubs,
  center,
  dark,
  onSelect,
}: {
  pins: MapPin[];
  selectedId?: string | null;
  hubs: MapHub[];
  center: [number, number];
  dark: boolean;
  onSelect?: (id: string) => void;
}) {
  const offsets = useDeclutter(pins, selectedId, hubs, center);
  return (
    <>
      {pins.map((p) => (
        <PinMarker
          key={p.id}
          id={p.id}
          lat={p.lat}
          lng={p.lng}
          label={p.label}
          selected={p.id === selectedId}
          active={!!p.active}
          dark={dark}
          offset={offsets[p.id]}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}
