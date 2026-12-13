import { useEffect, useRef } from "react";
import type { Map as LeafletMap, Circle as LeafletCircle, Marker as LeafletMarker, LayerGroup, TileLayer as LeafletTileLayer } from "leaflet";
import { cameras } from "@/data/mock";

type GeoPos = { lat: number; lng: number };
export type DetectionPin = GeoPos & {
  label: string;
  kind?: "case" | "detection" | "node";
  status?: "online" | "offline" | "pending_review" | "confirmed";
  onSelect?: () => void;
};
export type MapTrajectory = {
  from: GeoPos;
  to: GeoPos;
  label?: string;
  status?: "potential" | "confirmed";
};

type Props = {
  origin: GeoPos;
  radiusKm: number;
  pins?: DetectionPin[];
  trajectories?: MapTrajectory[];
  matches?: string[];
  compact?: boolean;
  interactive?: boolean;
  pin?: GeoPos | null;
  onPick?: (p: GeoPos) => void;
  className?: string;
  /** Keep the view fixed at this radius (km) so the map doesn't re-zoom and reload tiles on every radius change. */
  fitKm?: number;
  showMockCameras?: boolean;
};

/**
 * Real dark map (CARTO tiles via Leaflet) with the VisionTrack HUD on top:
 * last-seen point, animated search radius, camera pins that turn red on match.
 */
export function SearchMap({ origin, radiusKm, pins = [], trajectories = [], matches = [], compact = false, interactive = false, pin = null, onPick, className, fitKm, showMockCameras = true }: Props) {
  const holder = useRef<HTMLDivElement>(null);
  const lib = useRef<{ L: typeof import("leaflet"); map: LeafletMap } | null>(null);
  const layers = useRef<{
    cams?: LayerGroup;
    glow?: LeafletCircle;
    ring?: LeafletCircle;
    last?: LeafletMarker;
    pinMarker?: LeafletMarker;
    detectionPins?: LayerGroup;
    trajectories?: LayerGroup;
    picks?: LayerGroup;
  }>({});
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const pinsRef = useRef(pins);
  pinsRef.current = pins;
  const trajectoriesRef = useRef(trajectories);
  trajectoriesRef.current = trajectories;

  function renderDetectionPins(L: typeof import("leaflet"), group: LayerGroup, currentPins: DetectionPin[]) {
    group.clearLayers();
    currentPins.slice(0, 30).forEach((detection) => {
      if (!Number.isFinite(detection.lat) || !Number.isFinite(detection.lng)) return;
      const label = escapeHtml(detection.label);
      const isCase = detection.kind === "case";
      const isNode = detection.kind === "node";
      const online = detection.status === "online";
      const marker = L.marker([detection.lat, detection.lng], {
        title: detection.label,
        keyboard: Boolean(detection.onSelect),
        icon: L.divIcon({
          className: "",
          html: isNode
            ? `<div class="relative -translate-x-1/2 -translate-y-1/2"><span class="absolute -inset-1 rounded-full ${online ? "bg-success/35 animate-ping-soft" : "bg-muted/25"}"></span><span class="relative block h-3.5 w-3.5 rounded-full border-2 border-background ${online ? "bg-success" : "bg-muted-foreground"}"></span><span dir="ltr" class="absolute left-4 -top-1 whitespace-nowrap border border-border bg-background px-1 font-mono text-[9px] font-bold ${online ? "text-success" : "text-muted-foreground"}">${label} · ${online ? "ONLINE" : "OFFLINE"}</span></div>`
            : isCase
            ? `<div class="relative -translate-x-1/2 -translate-y-1/2"><span class="absolute -inset-1 rounded-full bg-warning/30 animate-ping-soft"></span><span class="relative block h-3.5 w-3.5 rounded-full border-2 border-foreground bg-warning"></span><span dir="ltr" class="absolute left-4 -top-1 whitespace-nowrap bg-warning px-1 font-mono text-[9px] font-bold text-ink">${label}</span></div>`
            : `<div class="relative -translate-x-1/2 -translate-y-1/2"><span class="absolute -inset-1 rounded-full ${detection.status === "confirmed" ? "bg-success/35" : "bg-warning/35"} animate-ping-soft"></span><span class="relative block h-3 w-3 rounded-full border border-foreground ${detection.status === "confirmed" ? "bg-success" : "bg-warning"}"></span><span dir="ltr" class="absolute left-4 -top-1 whitespace-nowrap ${detection.status === "confirmed" ? "bg-success text-ink" : "bg-warning text-ink"} px-1 font-mono text-[9px] font-bold">${label}</span></div>`,
          iconSize: [0, 0],
        }),
      }).addTo(group);
      if (detection.onSelect) marker.on("click", detection.onSelect);
    });
  }

  function renderTrajectories(L: typeof import("leaflet"), group: LayerGroup, currentTrajectories: MapTrajectory[]) {
    group.clearLayers();
    currentTrajectories.slice(0, 40).forEach((trajectory) => {
      const coordinates = [trajectory.from, trajectory.to];
      if (!coordinates.every((point) => Number.isFinite(point.lat) && Number.isFinite(point.lng))) return;
      const potential = trajectory.status === "potential";
      const line = L.polyline(coordinates.map((point) => [point.lat, point.lng] as [number, number]), {
        color: potential ? "#e3a735" : "#51b78c",
        weight: 2,
        opacity: potential ? 0.65 : 0.9,
        dashArray: potential ? "3 8" : "6 6",
      }).addTo(group);
      if (trajectory.label) {
        line.bindTooltip(
          `${escapeHtml(trajectory.label)} · ${potential ? "potential, unverified; not a route" : "reviewed sightings; not a street route"}`,
          { direction: "top", sticky: true },
        );
      }
    });
  }

  function escapeHtml(value: string) {
    return value.replace(/[&<>"']/g, (char) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "\"": "&quot;",
      "'": "&#39;",
    })[char] ?? char);
  }

  // Create the map once, client-side only (Leaflet is browser-only).
  useEffect(() => {
    let cancelled = false;
    let createdMap: LeafletMap | null = null;
    let fitFrame = 0;
    const tileTimeouts = new Set<number>();
    (async () => {
      try {
        const [leaflet] = await Promise.all([
          import("leaflet"),
          import("leaflet/dist/leaflet.css"),
        ]);
        if (cancelled || !holder.current || lib.current) return;
        const L = leaflet.default;
        const addTileTimeout = (layer: LeafletTileLayer) => {
          const timers = new WeakMap<HTMLImageElement, number>();
          const clearTimer = (event: { tile?: unknown }) => {
            if (!(event.tile instanceof HTMLImageElement)) return;
            const timeout = timers.get(event.tile);
            if (timeout === undefined) return;
            window.clearTimeout(timeout);
            tileTimeouts.delete(timeout);
            timers.delete(event.tile);
          };
          layer.on("tileloadstart", (event) => {
            const tile = "tile" in event ? event.tile : null;
            if (!(tile instanceof HTMLImageElement)) return;
            const timeout = window.setTimeout(() => {
              tileTimeouts.delete(timeout);
              tile.src = "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=";
            }, 8000);
            timers.set(tile, timeout);
            tileTimeouts.add(timeout);
          });
          layer.on("tileload", clearTimer);
          layer.on("tileerror", clearTimer);
          return layer;
        };
        const map = L.map(holder.current, {
          zoomControl: false,
          attributionControl: !compact,
          dragging: interactive,
          scrollWheelZoom: false,
          doubleClickZoom: false,
          boxZoom: false,
          keyboard: false,
          touchZoom: interactive,
          zoomSnap: 0.1,
        });
        createdMap = map;
        addTileTimeout(
          L.tileLayer(
            "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
            {
              attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics",
              maxZoom: 19,
              keepBuffer: 2,
              updateWhenZooming: false,
              errorTileUrl: "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=",
            },
          ),
        ).addTo(map);
        addTileTimeout(
          L.tileLayer(
            "https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}",
            {
              attribution: "",
              opacity: 0.55,
              maxZoom: 19,
              keepBuffer: 2,
              updateWhenZooming: false,
              errorTileUrl: "data:image/gif;base64,R0lGODlhAQABAAD/ACwAAAAAAQABAAACADs=",
            },
          ),
        ).addTo(map);

        const lt = layers.current;
        // Camera pins
        lt.cams = L.layerGroup(
          showMockCameras
            ? cameras.map((c) => {
                const hit = matches.includes(c.id);
                return L.marker([c.pos.lat, c.pos.lng], {
                  icon: L.divIcon({
                    className: "",
                    html: `<div class="relative -translate-x-1/2 -translate-y-1/2">${
                      hit
                        ? `<span class="absolute -inset-1.5 rounded-full bg-det-red/50 animate-ping-soft"></span><span class="relative block h-3 w-3 rounded-full bg-det-red glow-red"></span><span dir="ltr" class="absolute left-4 -top-1 whitespace-nowrap bg-det-red px-1 font-mono text-[9px] font-bold text-ink">${c.id}</span>`
                        : `<span class="block h-2.5 w-2.5 rotate-45 border border-det-cyan bg-background shadow-[0_0_6px_var(--det-cyan)]"></span>${compact ? "" : `<span dir="ltr" class="absolute left-4 -top-1 whitespace-nowrap font-mono text-[9px] text-det-cyan/80">${c.id}</span>`}`
                    }</div>`,
                    iconSize: [0, 0],
                  }),
                });
              })
            : [],
        ).addTo(map);
        lt.detectionPins = L.layerGroup().addTo(map);
        renderDetectionPins(L, lt.detectionPins, pinsRef.current ?? []);
        lt.trajectories = L.layerGroup().addTo(map);
        renderTrajectories(L, lt.trajectories, trajectoriesRef.current ?? []);
        // Search radius: heat fill + dashed boundary
        lt.glow = L.circle([origin.lat, origin.lng], {
          radius: radiusKm * 1000,
          stroke: false,
          fillColor: "var(--det-red)",
          fillOpacity: 0.18,
        }).addTo(map);
        lt.ring = L.circle([origin.lat, origin.lng], {
          radius: radiusKm * 1000,
          color: "var(--warning)",
          weight: 1.5,
          dashArray: "5 6",
          fill: false,
        }).addTo(map);
        // Last-seen marker
        lt.last = L.marker([origin.lat, origin.lng], {
          icon: L.divIcon({
            className: "",
            html: `<div class="relative -translate-x-1/2 -translate-y-1/2"><span class="absolute -inset-2 rounded-full bg-warning/40 animate-ping-soft"></span><span class="relative block h-3.5 w-3.5 rounded-full border-2 border-foreground bg-warning"></span>${compact ? "" : `<span dir="ltr" class="absolute left-5 -top-1 whitespace-nowrap bg-warning px-1 font-mono text-[9px] font-bold text-ink">LAST SEEN</span>`}</div>`,
            iconSize: [0, 0],
          }),
        }).addTo(map);
        if (interactive) {
          lt.picks = L.layerGroup().addTo(map);
          map.on("click", (e) => onPickRef.current?.({ lat: e.latlng.lat, lng: e.latlng.lng }));
        }
        map.setView([origin.lat, origin.lng], 14);
        lib.current = { L, map };
        // Position the view on the search radius once measured
        fitFrame = requestAnimationFrame(() => fit(map, origin, fitKm ?? radiusKm, false));
      } catch {
        createdMap?.remove();
        if (!cancelled) {
          holder.current?.setAttribute("data-map-unavailable", "true");
          console.warn("Leaflet map unavailable; showing the background fallback.");
        }
      }
    })();
    return () => {
      cancelled = true;
      if (fitFrame) cancelAnimationFrame(fitFrame);
      tileTimeouts.forEach((timeout) => window.clearTimeout(timeout));
      tileTimeouts.clear();
      lib.current?.map.remove();
      lib.current = null;
      layers.current = {};
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function fit(map: LeafletMap, o: GeoPos, km: number, animate = true) {
    map.fitBounds(
      [
        [o.lat - km / 111, o.lng - km / (111 * Math.cos((o.lat * Math.PI) / 180))],
        [o.lat + km / 111, o.lng + km / (111 * Math.cos((o.lat * Math.PI) / 180))],
      ],
      { padding: [12, 12], animate },
    );
  }

  // Update radius, origin and match highlights when props change.
  useEffect(() => {
    const cur = lib.current;
    if (!cur) return;
    const { L, map } = cur;
    const lt = layers.current;
    lt.glow?.setLatLng([origin.lat, origin.lng]).setRadius(Math.max(80, radiusKm * 1000));
    lt.ring?.setLatLng([origin.lat, origin.lng]).setRadius(Math.max(80, radiusKm * 1000));
    lt.last?.setLatLng([origin.lat, origin.lng]);
    // Rebuild camera pins so match highlights follow the matches prop
    lt.cams?.clearLayers();
    (showMockCameras ? cameras : []).forEach((c) => {
      const hit = matches.includes(c.id);
      L.marker([c.pos.lat, c.pos.lng], {
        icon: L.divIcon({
          className: "",
          html: `<div class="relative -translate-x-1/2 -translate-y-1/2">${hit
            ? `<span class="absolute -inset-1.5 rounded-full bg-det-red/50 animate-ping-soft"></span><span class="relative block h-3 w-3 rounded-full bg-det-red glow-red"></span><span dir="ltr" class="absolute left-4 -top-1 whitespace-nowrap bg-det-red px-1 font-mono text-[9px] font-bold text-ink">${c.id}</span>`
            : `<span class="block h-2.5 w-2.5 rotate-45 border border-det-cyan bg-background"></span>${compact ? "" : `<span dir="ltr" class="absolute left-4 -top-1 whitespace-nowrap font-mono text-[9px] text-det-cyan/80">${c.id}</span>`}`}</div>`,
          iconSize: [0, 0],
        }),
      }).addTo(lt.cams!);
    });
    lt.pinMarker?.remove();
    if (lt.detectionPins) renderDetectionPins(L, lt.detectionPins, pins ?? []);
    if (lt.trajectories) renderTrajectories(L, lt.trajectories, trajectories ?? []);
    if (pin) {
      lt.pinMarker = L.marker([pin.lat, pin.lng], {
        icon: L.divIcon({
          className: "",
          html: `<div class="relative -translate-x-1/2 -translate-y-1/2"><span class="absolute -inset-2 rounded-full bg-det-red/40 animate-ping-soft"></span><span class="relative block h-3 w-3 rounded-full bg-det-red glow-red"></span></div>`,
          iconSize: [0, 0],
        }),
      }).addTo(map);
    }
    if (fitKm === undefined) fit(map, origin, radiusKm);
  }, [
    origin.lat,
    origin.lng,
    radiusKm,
    matches.join("|"),
    compact,
    showMockCameras,
    pin?.lat,
    pin?.lng,
    pins?.map((item) => `${item.kind ?? "detection"}:${item.status ?? ""}:${item.label}:${item.lat}:${item.lng}:${Boolean(item.onSelect)}`).join("|"),
    trajectories?.map((item) => `${item.status ?? ""}:${item.label ?? ""}:${item.from.lat}:${item.from.lng}:${item.to.lat}:${item.to.lng}`).join("|"),
  ]);

  return (
    <div
      ref={holder}
      role="img"
      aria-label="Search map over Cairo"
      className={`relative overflow-hidden border border-border bg-background leaflet-hud ${interactive ? "cursor-crosshair" : ""} ${className ?? "aspect-[4/3] w-full"}`}
    />
  );
}
