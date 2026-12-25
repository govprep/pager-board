import type mapboxgl from "mapbox-gl";
import type { GeoJSONSource } from "mapbox-gl";
import type { CurrentFireWeatherStation } from "@/lib/fire-weather-observations";
import { clicked } from "@/lib/map-features";
import type { WeatherMode } from "@/lib/map-weather";
import { LYR, SRC, WEATHER_SURFACE_LAYERS } from "./style";

// What a tap on the map does. Bound once, when the map is built, so anything
// that changes afterwards is read through a getter rather than closed over.
export function bindMapClicks(
  map: mapboxgl.Map,
  {
    openCard,
    closeCard,
    selectWeather,
    weatherMode,
    stations,
  }: {
    openCard: (key: string) => void;
    closeCard: () => void;
    selectWeather: (id: string | null) => void;
    weatherMode: () => WeatherMode;
    stations: () => CurrentFireWeatherStation[];
  },
): void {
  map.on("click", LYR.point, (e) => {
    const key = clicked(e.features?.[0])?.properties?.key;
    if (typeof key === "string") {
      openCard(key);
    }
  });
  map.on("click", LYR.clusters, (e) => {
    const feature = clicked(e.features?.[0]);
    const clusterId = feature?.properties?.cluster_id;
    const source = map.getSource(SRC.clustered) as GeoJSONSource | undefined;
    const centre = feature?.geometry?.coordinates;
    if (!source || typeof clusterId !== "number" || !centre) return;
    source.getClusterExpansionZoom(clusterId, (err, zoom) => {
      if (err || zoom == null) {
        // Fall back to stepping in — the cluster still opens, just less neatly.
        map.easeTo({ center: centre, zoom: map.getZoom() + 2 });
        return;
      }
      map.easeTo({ center: centre, zoom });
    });
  });
  // Jobs win when a weather surface and a job overlap. Otherwise any point on
  // the coloured surface opens the nearest contributing station.
  map.on("click", (e) => {
    const hits = map.queryRenderedFeatures(e.point, {
      layers: [LYR.point, LYR.clusters].filter((id) => map.getLayer(id)),
    });
    if (hits.length > 0) return;

    if (weatherMode() !== "off") {
      const weatherHits = map.queryRenderedFeatures(e.point, {
        layers: [LYR.weatherStation, ...WEATHER_SURFACE_LAYERS].filter((id) => map.getLayer(id)),
      });
      let nearest: { id: string; distance: number } | null = null;
      const seen = new Set<string>();
      for (const hit of weatherHits) {
        const feature = clicked(hit);
        const id = feature?.properties?.id;
        if (typeof id !== "string" || seen.has(id)) continue;
        seen.add(id);
        const station = stations().find((candidate) => candidate.id === id);
        if (!station) continue;
        const point = map.project([station.lng, station.lat]);
        const distance = Math.hypot(point.x - e.point.x, point.y - e.point.y);
        if (!nearest || distance < nearest.distance) nearest = { id, distance };
      }
      if (nearest) {
        selectWeather(nearest.id);
        return;
      }
    }

    closeCard();
    selectWeather(null);
  });
  for (const id of [LYR.point, LYR.clusters, LYR.weatherStation, ...WEATHER_SURFACE_LAYERS]) {
    map.on("mouseenter", id, () => { map.getCanvas().style.cursor = "pointer"; });
    map.on("mouseleave", id, () => { map.getCanvas().style.cursor = ""; });
  }
}
