"use client";

import { useEffect, useMemo } from "react";
import L from "leaflet";
import { Circle, MapContainer, Marker, TileLayer, useMap } from "react-leaflet";
import type { JobMapProps, MapPin } from "./JobMap";

const METERS_PER_MILE = 1609.344;
const BRAND = "#0a8f6a";

// CARTO basemaps now require an API key; use standard OSM tiles, softened via CSS (globals.css).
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

function priceIcon(label: string, selected: boolean, active: boolean) {
  const tone = selected
    ? "bg-brand text-white border-brand scale-110"
    : active
      ? "bg-ink text-white border-ink"
      : "bg-white text-ink border-line";
  const tail = selected ? "bg-brand border-brand" : active ? "bg-ink border-ink" : "bg-white border-line";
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
function FitRadius({ center, radiusMiles, pins }: { center: [number, number]; radiusMiles: number; pins: MapPin[] }) {
  const map = useMap();
  const [lat, lng] = center;
  const key = pins.map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`).sort().join("|");
  useEffect(() => {
    const pts = key ? key.split("|").map((s) => s.split(",").map(Number) as [number, number]) : [];
    if (pts.length) {
      const b = L.latLngBounds([[lat, lng], ...pts]);
      map.fitBounds(b.pad(0.35), { padding: [40, 40], maxZoom: 13, animate: true });
    } else {
      map.fitBounds(L.latLng(lat, lng).toBounds(radiusMiles * METERS_PER_MILE * 2), { padding: [12, 12], animate: true });
    }
  }, [map, lat, lng, radiusMiles, key]);
  return null;
}

/** Keep the selected pin on screen. */
function PanToSelected({ pos }: { pos: [number, number] | null }) {
  const map = useMap();
  const lat = pos?.[0];
  const lng = pos?.[1];
  useEffect(() => {
    if (lat == null || lng == null) return;
    map.panInside([lat, lng], { padding: [48, 48] });
  }, [map, lat, lng]);
  return null;
}

function PinMarker({
  id,
  lat,
  lng,
  label,
  selected,
  active,
  onSelect,
}: {
  id: string;
  lat: number;
  lng: number;
  label: string;
  selected: boolean;
  active: boolean;
  onSelect?: (id: string) => void;
}) {
  const icon = useMemo(() => priceIcon(label, selected, active), [label, selected, active]);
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

export default function LeafletMap({ center, radiusMiles, pins, selectedId, onSelect }: Omit<JobMapProps, "className">) {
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
        pathOptions={{ color: BRAND, weight: 1.5, opacity: 0.6, fillColor: BRAND, fillOpacity: 0.07 }}
        interactive={false}
      />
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
          onSelect={onSelect}
        />
      ))}
      <FitRadius center={center} radiusMiles={radiusMiles} pins={pins} />
      <PanToSelected pos={selected ? [selected.lat, selected.lng] : null} />
    </MapContainer>
  );
}
