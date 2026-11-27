"use client";

import { useEffect, useMemo } from "react";
import L from "leaflet";
import { Circle, MapContainer, Marker, TileLayer, useMap } from "react-leaflet";
import type { JobMapProps, MapHub, MapPin } from "./JobMap";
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

function priceIcon(label: string, selected: boolean, active: boolean, dark: boolean) {
  const idle = dark ? "bg-white text-ink border-ink border-2" : "bg-white text-ink border-line";
  const tone = selected
    ? `bg-brand text-white ${dark ? "border-white border-2" : "border-brand"} scale-110`
    : active
      ? "bg-ink text-white border-white border-2"
      : idle;
  const tail = selected ? "bg-brand border-brand" : active ? "bg-ink border-ink" : dark ? "bg-white border-ink" : "bg-white border-line";
  return L.divIcon({
    className: "",
    iconSize: [80, 40],
    iconAnchor: [40, 40],
    html: `<div class="flex h-full w-full items-end justify-center pb-1.5">
      <div class="relative origin-bottom rounded-full border px-2.5 py-1 text-[13px] font-extrabold leading-none shadow-lg transition-transform ${tone}">
        ${esc(label)}
        <span class="absolute -bottom-[5px] left-1/2 h-2.5 w-2.5 -translate-x-1/2 rotate-45 border-b border-r ${tail}"></span>
      </div>
    </div>`,
  });
}

/**
 * Fit the view to the crew base + job pins (so nearby pins don't pile up at a
 * 25-mile zoom). With no pins, fit the whole radius circle.
 */
function FitRadius({
  center,
  radiusMiles,
  pins,
  insetTop,
  insetBottom,
}: {
  center: [number, number];
  radiusMiles: number;
  pins: MapPin[];
  insetTop: number;
  insetBottom: number;
}) {
  const map = useMap();
  const [lat, lng] = center;
  const key = pins.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).sort().join("|");
  useEffect(() => {
    const pts = key ? key.split("|").map((s) => s.split(",").map(Number) as [number, number]) : [];
    const opts = { paddingTopLeft: [40, 40 + insetTop] as L.PointTuple, paddingBottomRight: [40, 40 + insetBottom] as L.PointTuple };
    if (pts.length) {
      const b = L.latLngBounds([[lat, lng], ...pts]);
      map.fitBounds(b.pad(0.35), { ...opts, maxZoom: 13, animate: true });
    } else {
      map.fitBounds(L.latLng(lat, lng).toBounds(radiusMiles * METERS_PER_MILE * 2), {
        paddingTopLeft: [12, 12 + insetTop],
        paddingBottomRight: [12, 12 + insetBottom],
        animate: true,
      });
    }
  }, [map, lat, lng, radiusMiles, key, insetTop, insetBottom]);
  return null;
}

/** Keep the selected pin on screen. */
function PanToSelected({ pos, insetTop, insetBottom }: { pos: [number, number] | null; insetTop: number; insetBottom: number }) {
  const map = useMap();
  const lat = pos?.[0];
  const lng = pos?.[1];
  useEffect(() => {
    if (lat == null || lng == null) return;
    map.panInside([lat, lng], { paddingTopLeft: [48, 48 + insetTop], paddingBottomRight: [48, 48 + insetBottom] });
  }, [map, lat, lng, insetTop, insetBottom]);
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
  onSelect,
}: {
  id: string;
  lat: number;
  lng: number;
  label: string;
  selected: boolean;
  active: boolean;
  dark: boolean;
  onSelect?: (id: string) => void;
}) {
  const icon = useMemo(() => priceIcon(label, selected, active, dark), [label, selected, active, dark]);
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

export default function LeafletMap({ center, radiusMiles, pins, selectedId, onSelect, dark = false, hubs = [], insetTop = 0, insetBottom = 0 }: Omit<JobMapProps, "className">) {
  const selected = pins.find((p) => p.id === selectedId);
  return (
    <MapContainer
      center={center}
      zoom={11}
      zoomControl={false}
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
      <Marker position={center} icon={baseIcon} interactive={false} zIndexOffset={-100} />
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
          onSelect={onSelect}
        />
      ))}
      <FitRadius center={center} radiusMiles={radiusMiles} pins={pins} insetTop={insetTop} insetBottom={insetBottom} />
      <PanToSelected pos={selected ? [selected.lat, selected.lng] : null} insetTop={insetTop} insetBottom={insetBottom} />
    </MapContainer>
  );
}
