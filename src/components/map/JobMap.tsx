"use client";

import dynamic from "next/dynamic";
import clsx from "clsx";
import { useColorScheme } from "@/lib/colorScheme";

/** A job pin on the crew radar map. `label` is the price tag text (e.g. "$191"). `active` = the crew's own active job. */
export interface MapPin {
  id: string;
  lat: number;
  lng: number;
  label: string;
  active?: boolean;
}

/** A business hub (e.g. BrightClean Ypsilanti) with its free-travel radius. */
export interface MapHub {
  lat: number;
  lng: number;
  label: string;
  freeRadiusMiles?: number | null;
}

export interface JobMapProps {
  center: [number, number];
  radiusMiles: number;
  pins: MapPin[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  className?: string;
  /** Dasher-style dark basemap. */
  dark?: boolean;
  /** Hubs drawn as a distinct marker plus a dashed free-radius ring. */
  hubs?: MapHub[];
  /** Pixels covered by overlays at the top / bottom (floating bars, sheets) — kept clear when fitting pins. */
  insetTop?: number;
  insetBottom?: number;
  /** What the red center dot is, in words ("your base", "the BrightClean hub"). Used by the locate fallback. */
  homeLabel?: string;
  /** Distance in px from the bottom edge for the locate / zoom buttons (defaults to insetBottom + 12). */
  controlsBottom?: number;
}

// Leaflet touches `window` at import time, so the real map is client-only.
const LeafletMap = dynamic(() => import("./LeafletMap"), {
  ssr: false,
  loading: () => <div className="h-full w-full animate-pulse bg-surface-2" />,
});

/**
 * Crew radar / owner map: base location (pulsing dot), radius circle, hubs and price-tag job pins over OSM tiles,
 * plus the device's own position (blue dot), a locate / re-center button, "show everything" and desktop zoom.
 */
export function JobMap({ className, dark: darkProp, ...props }: JobMapProps) {
  // In dark mode every map uses the dark basemap, not only the crew radar.
  const { dark: appDark } = useColorScheme();
  const dark = !!darkProp || appDark;
  return (
    <div className={clsx("relative isolate overflow-hidden", dark ? "cs-dark bg-[#16181d]" : "bg-surface-2", className)}>
      <LeafletMap {...props} dark={dark} />
    </div>
  );
}
