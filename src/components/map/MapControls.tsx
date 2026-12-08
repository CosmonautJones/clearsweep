"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import L from "leaflet";
import { Circle, Marker, useMap, useMapEvents } from "react-leaflet";
import clsx from "clsx";
import { LocateFixed, Locate, Maximize2, Minus, Navigation, Plus } from "lucide-react";
import type { LivePosition, LiveStatus } from "./useLiveLocation";

/** Blue "you are here" dot (Google / Uber style), distinct from the red base pin. Rotated cone = heading while moving. */
function liveIcon(heading: number | null) {
  const cone =
    heading == null
      ? ""
      : `<svg class="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2" width="56" height="56" viewBox="0 0 56 56" style="transform:translate(-50%,-50%) rotate(${Math.round(heading)}deg)" aria-hidden="true">
          <defs><linearGradient id="cs-cone" x1="0" y1="1" x2="0" y2="0"><stop offset="0" stop-color="#2563eb" stop-opacity=".45"/><stop offset="1" stop-color="#2563eb" stop-opacity="0"/></linearGradient></defs>
          <path d="M28 28 L16 2 A28 28 0 0 1 40 2 Z" fill="url(#cs-cone)"/>
        </svg>`;
  return L.divIcon({
    className: "",
    iconSize: [22, 22],
    iconAnchor: [11, 11],
    html: `<span class="relative block h-[22px] w-[22px]">${cone}
      <span class="absolute inset-0 rounded-full border-[3px] border-white bg-[#2563eb] shadow-[0_1px_6px_rgba(0,0,0,.45)]"></span>
    </span>`,
  });
}

export function LiveDot({ pos }: { pos: LivePosition }) {
  const icon = useMemo(() => liveIcon(pos.heading), [pos.heading]);
  return (
    <>
      {/* Hide a huge accuracy halo (wifi / IP fixes): it would wash over the whole map. */}
      {pos.accuracy > 15 && pos.accuracy < 3000 && (
        <Circle
          center={[pos.lat, pos.lng]}
          radius={pos.accuracy}
          pathOptions={{ className: "cs-accuracy", weight: 1, opacity: 0.5, fillOpacity: 0.12 }}
          interactive={false}
        />
      )}
      <Marker position={[pos.lat, pos.lng]} icon={icon} interactive={false} zIndexOffset={900} title="You are here" />
    </>
  );
}

export interface MapControlsProps {
  /** Where "re-center" goes when live location is off (crew base, or the main hub). */
  home: [number, number];
  /** Spoken name of `home`, e.g. "your base". */
  homeLabel: string;
  live: { status: LiveStatus; pos: LivePosition | null; start: () => void };
  /** True while the map frames everything on its own; false once the user pans / zooms / locates. */
  follow: boolean;
  onUserMove: () => void;
  onOverview: () => void;
  /** Timestamp until which map movement is ours (fitBounds / flyTo), not the user's. */
  programmaticUntil: React.MutableRefObject<number>;
  insetTop: number;
  bottom: number;
  dark: boolean;
}

const LOCATE_ZOOM = 14;

/**
 * Floating map buttons: locate / re-center, "show everything", and +/- on mouse devices.
 * A "Re-center" pill appears when you (or your base) have scrolled off the map.
 */
export function MapControls({
  home,
  homeLabel,
  live,
  follow,
  onUserMove,
  onOverview,
  programmaticUntil,
  insetTop,
  bottom,
  dark,
}: MapControlsProps) {
  const map = useMap();
  const box = useRef<HTMLDivElement>(null);
  const pill = useRef<HTMLDivElement>(null);
  const [lost, setLost] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const wantFly = useRef(false);

  // Buttons sit inside the map container: keep their taps from dragging / double-click-zooming the map.
  useEffect(() => {
    for (const el of [box.current, pill.current]) {
      if (!el) continue;
      L.DomEvent.disableClickPropagation(el);
      L.DomEvent.disableScrollPropagation(el);
    }
  }, [lost]);

  const target = live.pos ? ([live.pos.lat, live.pos.lng] as [number, number]) : home;
  const [tLat, tLng] = target;

  const checkLost = () => {
    const size = map.getSize();
    const tl = map.containerPointToLatLng([0, insetTop]);
    const br = map.containerPointToLatLng([size.x, Math.max(insetTop + 1, size.y - bottom)]);
    setLost(!L.latLngBounds(tl, br).contains([tLat, tLng]));
  };

  useMapEvents({
    dragstart: onUserMove,
    zoomstart: () => {
      if (Date.now() > programmaticUntil.current) onUserMove();
    },
    moveend: checkLost,
    resize: checkLost,
  });
  // Re-check when the target itself moves (new GPS fix, base changed) or the layout changes.
  useEffect(checkLost, [tLat, tLng, insetTop, bottom]); // eslint-disable-line react-hooks/exhaustive-deps

  const flyTo = (to: [number, number]) => {
    programmaticUntil.current = Date.now() + 1500;
    map.flyTo(to, Math.max(map.getZoom(), LOCATE_ZOOM), { duration: 0.8 });
  };

  // First fix after a tap on "locate": go there.
  useEffect(() => {
    if (wantFly.current && live.pos) {
      wantFly.current = false;
      flyTo([live.pos.lat, live.pos.lng]);
    }
  }, [live.pos]); // eslint-disable-line react-hooks/exhaustive-deps

  // Permission refused / no GPS: fall back to home and say why, once per tap.
  useEffect(() => {
    if (!wantFly.current) return;
    if (live.status === "denied" || live.status === "unavailable") {
      wantFly.current = false;
      flyTo(home);
      setNote(live.status === "denied" ? `Location is off, so this is ${homeLabel}.` : `Can't find you right now. This is ${homeLabel}.`);
    }
  }, [live.status]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => setNote(null), 3500);
    return () => clearTimeout(t);
  }, [note]);

  const locate = () => {
    onUserMove();
    if (live.pos) {
      flyTo([live.pos.lat, live.pos.lng]);
    } else {
      // Go home right away so nobody is left staring at an empty patch of map while the browser asks for
      // permission (or while a refused permission is asked again); the first fix then moves on to you.
      wantFly.current = true;
      flyTo(home);
      live.start();
    }
  };

  const btn = clsx(
    "flex h-11 w-11 items-center justify-center rounded-full shadow-lg ring-1 transition active:scale-95",
    dark ? "bg-zinc-900/95 text-white ring-white/15" : "bg-card text-ink ring-black/10",
  );
  const LocIcon = live.status === "on" ? LocateFixed : Locate;

  return (
    <>
      <div ref={box} className="absolute right-3 z-[1000] flex flex-col items-end gap-2" style={{ bottom }}>
        <div className={clsx("hidden flex-col overflow-hidden rounded-full shadow-lg ring-1 pointer-fine:flex", dark ? "bg-zinc-900/95 text-white ring-white/15" : "bg-card text-ink ring-black/10")}>
          <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => map.zoomIn()} className="flex h-10 w-11 items-center justify-center">
            <Plus className="h-4 w-4" />
          </button>
          <span className={clsx("mx-2 h-px", dark ? "bg-white/15" : "bg-line")} />
          <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => map.zoomOut()} className="flex h-10 w-11 items-center justify-center">
            <Minus className="h-4 w-4" />
          </button>
        </div>
        {!follow && (
          <button type="button" aria-label="Show everything" title="Show everything" onClick={onOverview} className={clsx(btn, "animate-fade-in")}>
            <Maximize2 className="h-[18px] w-[18px]" />
          </button>
        )}
        <button
          type="button"
          aria-label={live.status === "on" ? "Go to my location" : "Show my location"}
          title={live.status === "on" ? "Go to my location" : "Show my location"}
          onClick={locate}
          className={btn}
        >
          <LocIcon className={clsx("h-5 w-5", live.status === "on" && "text-[#2563eb]", live.status === "locating" && "animate-pulse")} />
        </button>
      </div>

      <div ref={pill} className="pointer-events-none absolute inset-x-0 z-[1000] flex justify-center px-16" style={{ bottom: bottom + 4 }}>
        {note ? (
          <span role="status" className="rounded-full bg-black/80 px-3.5 py-2 text-center text-xs font-semibold text-white shadow-lg animate-fade-in">
            {note}
          </span>
        ) : (
          lost &&
          !follow && (
            <button
              type="button"
              onClick={locate}
              className="pointer-events-auto flex items-center gap-1.5 rounded-full bg-[#2563eb] px-4 py-2.5 text-sm font-bold text-white shadow-xl animate-fade-in active:scale-95"
            >
              <Navigation className="h-4 w-4 fill-current" /> Re-center
            </button>
          )
        )}
      </div>
    </>
  );
}
