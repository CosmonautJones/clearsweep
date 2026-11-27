"use client";
// STUB — owned by the crew agent (Leaflet + OSM, client-only via next/dynamic).
export interface MapPin { id: string; lat: number; lng: number; label: string; active?: boolean }
export function JobMap(_props: {
  center: [number, number];
  radiusMiles: number;
  pins: MapPin[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  className?: string;
}) {
  return null;
}
