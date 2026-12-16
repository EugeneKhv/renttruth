"use client";

// The map itself. This module (and the MapLibre library and its stylesheet) is only fetched after the visitor presses "Show map".
import * as maplibre from "maplibre-gl";
import "maplibre-gl/dist/maplibre-gl.css";
import { useEffect, useRef, useState } from "react";
import { circleRing, mapCategories, type MapPlace, type MapPoint } from "@/lib/map-places";
import { isAllowedMapUrl, type MapConfig } from "@/lib/map-config";
import { distance } from "./amenities-panel";

const emptyStyle = { version: 8 as const, sources: {}, layers: [{ id: "background", type: "background" as const, paint: { "background-color": "#eef1ec" } }] };

const circle = (centre: MapPoint, radius: number): GeoJSON.Feature<GeoJSON.Polygon> =>
  ({ type: "Feature", properties: {}, geometry: { type: "Polygon", coordinates: [circleRing(centre, radius)] } });

export default function MapCanvas({ config, building, places, showArea, onError }: {
  config: Exclude<MapConfig, { mode: "off" }>; building: MapPoint; places: MapPlace[]; showArea: boolean; onError: (message: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const mapRef = useRef<maplibre.Map | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (!container.current) return;
    let map: maplibre.Map;
    try {
      // Without WebGL nothing can be drawn: say so at once. The text lists of the page stay.
      const probe = document.createElement("canvas");
      if (!probe.getContext("webgl2") && !probe.getContext("webgl")) throw new Error("no WebGL");
      maplibre.setWorkerUrl("/maplibre/maplibre-gl-worker.mjs");
      const allowed = config.mode === "style" ? config.allowedOrigins : [];
      map = new maplibre.Map({
        container: container.current, center: [building.longitude, building.latitude], zoom: 15,
        style: config.mode === "style" ? config.styleUrl : emptyStyle,
        attributionControl: config.mode === "style" ? { customAttribution: config.attribution } : false,
        cooperativeGestures: true,
        // Every request of the map (style, tiles, sprites, glyphs) must go to an allowed origin. Nothing identifying is sent:
        // no cookies (cross-origin requests carry none), no custom headers, no referrer (the page address holds the building number).
        transformRequest: url => isAllowedMapUrl(url, allowed) ? { url, referrerPolicy: "no-referrer" } : { url: "about:blank#blocked-by-renttruth" },
      });
    } catch {
      onError("The map could not be started in this browser (it needs WebGL). All places are still listed as text on this page.");
      return;
    }
    mapRef.current = map;
    map.addControl(new maplibre.NavigationControl({ showCompass: false }), "top-right");
    map.on("error", () => onError("The map background could not be loaded. All places are still listed as text on this page."));
    map.on("load", () => {
      map.addSource("places", { type: "geojson", data: { type: "FeatureCollection", features: [] } });
      map.addSource("area", { type: "geojson", data: circle(building, 500) });
      map.addSource("building", { type: "geojson", data: { type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [building.longitude, building.latitude] } } });
      map.addLayer({ id: "area-line", type: "line", source: "area", paint: { "line-color": "#111827", "line-width": 2, "line-dasharray": [2, 2] }, layout: { visibility: "none" } });
      map.addLayer({ id: "places", type: "circle", source: "places", paint: {
        "circle-radius": 7, "circle-stroke-width": 2, "circle-stroke-color": "#ffffff",
        "circle-color": ["match", ["get", "category"], ...mapCategories.flatMap(category => [category.id, category.color]), "#000000"] as unknown as string } });
      map.addLayer({ id: "building", type: "circle", source: "building", paint: { "circle-radius": 10, "circle-color": "#111827", "circle-stroke-width": 3, "circle-stroke-color": "#facc15" } });
      map.on("click", "places", event => {
        const feature = event.features?.[0];
        if (!feature) return;
        const { name, meters, approximate } = feature.properties as { name: string; meters: number; approximate: boolean | string };
        const note = approximate === true || approximate === "true" ? " (approximate marker)" : "";
        new maplibre.Popup({ closeButton: true }).setLngLat(event.lngLat).setText(`${name}: about ${distance(Number(meters))} from the building${note}`).addTo(map);
      });
      map.on("mouseenter", "places", () => { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", "places", () => { map.getCanvas().style.cursor = ""; });
      setReady(true);
    });
    return () => { setReady(false); mapRef.current = null; map.remove(); };
  }, [config, building, onError]);

  useEffect(() => {
    const map = mapRef.current;
    if (!ready || !map) return;
    (map.getSource("places") as maplibre.GeoJSONSource | undefined)?.setData({
      type: "FeatureCollection",
      features: places.map(place => ({ type: "Feature", properties: { category: place.category, name: place.name, meters: place.meters, approximate: place.approximate },
        geometry: { type: "Point", coordinates: [place.longitude, place.latitude] } })),
    });
  }, [ready, places]);

  useEffect(() => {
    const map = mapRef.current;
    if (ready && map?.getLayer("area-line")) map.setLayoutProperty("area-line", "visibility", showArea ? "visible" : "none");
  }, [ready, showArea]);

  return <div ref={container} role="region" aria-label="Map of places near the building. The same places are listed as text on this page." tabIndex={0}
    className="mt-3 h-72 w-full overflow-hidden rounded-xl border border-line sm:h-96" data-ready={ready} />;
}
