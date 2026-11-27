"use client";

import dynamic from "next/dynamic";
import clsx from "clsx";

/** A job pin on the crew radar map. `label` is the price tag text (e.g. "$191"). `active` = the crew's own active job. */
export interface MapPin {
  id: string;
  lat: number;
  lng: number;
  label: string;
  active?: boolean;
}

export interface JobMapProps {
  center: [number, number];
  radiusMiles: number;
  pins: MapPin[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  className?: string;
}

// Leaflet touches `window` at import time, so the real map is client-only.
const LeafletMap = dynamic(() => import("./LeafletMap"), {
  ssr: false,
  loading: () => <div className="h-full w-full animate-pulse bg-surface-2" />,
});

/** Crew radar map: base location (pulsing dot), radius circle and price-tag job pins. CARTO Positron tiles over OSM. */
export function JobMap({ className, ...props }: JobMapProps) {
  return (
    <div className={clsx("relative isolate overflow-hidden bg-surface-2", className)}>
      <LeafletMap {...props} />
    </div>
  );
}
