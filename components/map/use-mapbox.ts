"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import mapboxgl from "mapbox-gl";
import type { GeoJSONSource } from "mapbox-gl";
import type { FireWeatherCoverage } from "@/lib/fire-weather-coverage";
import {
  featureFor,
  scatter,
  weatherFeature,
  type JobFeature,
  type Placed,
  type WeatherFeature,
} from "@/lib/map-features";
import { weatherColor } from "@/lib/map-weather";
import { installJobLayers } from "./job-layers";
import { bindMapClicks } from "./map-clicks";
import { HOME, LYR, SRC, STYLES, WEATHER_SURFACE_LAYERS, type BaseMap } from "./style";
import type { FireWeather } from "./use-fire-weather";
import type { JobCardState } from "./use-job-card";
import type { MapSettings } from "./use-map-settings";
import { installWeatherLayers } from "./weather-layers";

// The Mapbox instance: built once, then told about every change. The order of
// the effects here matters — the map has to exist before the ones that feed it,
// and handlers registered at build time only ever see state through refs.
export function useMapbox({
  token,
  container,
  settings: { hours, heat, weatherMode, basemap, heatRef, weatherModeRef },
  weather: {
    weatherStations, weatherCoverage, weatherStale,
    selectedWeatherId, selectWeather, weatherStationsRef, selectedWeatherRef,
  },
  card: { selectedKey, selectedRef, openCard, closeCard },
  placed,
  placedRef,
  now,
  freshKeys,
}: {
  token: string | undefined;
  container: RefObject<HTMLDivElement | null>;
  settings: MapSettings;
  weather: FireWeather;
  card: JobCardState;
  placed: Placed[];
  placedRef: RefObject<Map<string, Placed>>;
  now: number;
  freshKeys: Map<string, number>;
}) {
  const [mapFailed, setMapFailed] = useState(false);

  const mapRef = useRef<mapboxgl.Map | null>(null);
  const layersReady = useRef(false);
  const dataRef = useRef<{ type: "FeatureCollection"; features: JobFeature[] }>({
    type: "FeatureCollection",
    features: [],
  });
  const weatherDataRef = useRef<{ type: "FeatureCollection"; features: WeatherFeature[] }>({
    type: "FeatureCollection",
    features: [],
  });
  const weatherCoverageRef = useRef<FireWeatherCoverage>({ type: "FeatureCollection", features: [] });
  const fittedRef = useRef(false);
  // The style the map is actually showing. A basemap switch is asked for by
  // state and answered by the map, and the two are only in step once the new
  // style has loaded — so what has been applied is tracked rather than inferred.
  const appliedStyle = useRef<BaseMap>("dark");

  // Everything the style owns. Re-run verbatim after a basemap switch, which
  // throws the old style's sources and layers away with it.
  const installLayers = useCallback((map: mapboxgl.Map) => {
    installWeatherLayers(map, weatherDataRef.current, weatherCoverageRef.current, weatherModeRef.current);
    installJobLayers(map, dataRef.current);
    layersReady.current = true;
    // A style reload arrives with the layers at their defaults, so everything
    // the user had set is re-stated here rather than waiting on a state change
    // that isn't coming.
    const showWeather = weatherModeRef.current !== "off";
    map.setLayoutProperty(LYR.heat, "visibility", heatRef.current && !showWeather ? "visible" : "none");
    for (const id of [...WEATHER_SURFACE_LAYERS, LYR.weatherStation, LYR.weatherSelected]) {
      map.setLayoutProperty(id, "visibility", showWeather ? "visible" : "none");
    }
    map.setFilter(LYR.weatherSelected, ["==", ["get", "id"], selectedWeatherRef.current ?? ""]);
    map.setFilter(LYR.selected, ["==", ["get", "key"], selectedRef.current ?? " "]);
    for (const id of [SRC.plain, SRC.clustered]) {
      (map.getSource(id) as GeoJSONSource | undefined)?.setData(dataRef.current);
    }
    (map.getSource(SRC.weather) as GeoJSONSource | undefined)?.setData(weatherDataRef.current);
    (map.getSource(SRC.weatherCoverage) as GeoJSONSource | undefined)?.setData(weatherCoverageRef.current);
  }, []);

  // Build the map once. Style changes and data updates are applied to it in
  // their own effects below rather than by rebuilding.
  useEffect(() => {
    if (!token || !container.current || mapRef.current) return;
    mapboxgl.accessToken = token;

    let map: mapboxgl.Map;
    try {
      map = new mapboxgl.Map({
        container: container.current,
        style: STYLES.dark,
        center: HOME.center,
        zoom: HOME.zoom,
        attributionControl: true,
        // The board is read at a glance and often one-handed; a map that has
        // rotated itself off north is one more thing to undo.
        pitchWithRotate: false,
        dragRotate: false,
      });
    } catch {
      setMapFailed(true);
      return;
    }

    mapRef.current = map;
    // Mapbox reports every failed tile, glyph and sprite here, not just a map
    // that can't start. With our layers on it the map is working and a missing
    // tile is a gap that fills itself in; without them there is nothing to show.
    map.on("error", () => {
      if (mapRef.current === map && !map.getLayer(LYR.point)) setMapFailed(true);
    });
    map.addControl(new mapboxgl.NavigationControl({ showCompass: false }), "bottom-right");
    map.on("load", () => {
      setMapFailed(false);
      // The container is sized by CSS that may settle after the map was built
      // (the topbar publishes its own height, and a phone rotates); measuring
      // again here is cheap and a mis-sized canvas is invisible until it isn't.
      map.resize();
      installLayers(map);
    });
    // A basemap switch throws the style away and everything in it; put it back.
    map.on("style.load", () => {
      layersReady.current = false;
      setMapFailed(false);
      installLayers(map);
    });

    bindMapClicks(map, {
      openCard,
      closeCard,
      selectWeather,
      weatherMode: () => weatherModeRef.current,
      stations: () => weatherStationsRef.current,
    });

    return () => {
      map.remove();
      mapRef.current = null;
      layersReady.current = false;
    };
  }, [token, installLayers]);

  // Feed the sources. Cheap enough to run on every change: setData is a diff on
  // the worker's side, and the whole window is a few hundred points.
  useEffect(() => {
    const features = placed.map((p) =>
      featureFor(p, now, hours * 3_600_000, freshKeys.has(p.entry.key)),
    );
    dataRef.current = { type: "FeatureCollection", features };
    const map = mapRef.current;
    if (!map || !layersReady.current) return;
    for (const id of [SRC.plain, SRC.clustered]) {
      (map.getSource(id) as GeoJSONSource | undefined)?.setData(dataRef.current);
    }
  }, [placed, now, hours, freshKeys]);

  useEffect(() => {
    const features = weatherStations.map((station) => weatherFeature(station, weatherStale));
    weatherDataRef.current = { type: "FeatureCollection", features };
    weatherCoverageRef.current = weatherStale
      ? { type: "FeatureCollection", features: [] }
      : weatherCoverage;
    const map = mapRef.current;
    if (!map || !layersReady.current) return;
    (map.getSource(SRC.weather) as GeoJSONSource | undefined)?.setData(weatherDataRef.current);
    (map.getSource(SRC.weatherCoverage) as GeoJSONSource | undefined)?.setData(weatherCoverageRef.current);
  }, [weatherStations, weatherCoverage, weatherStale]);

  // Frame the traffic the first time there is any. Only once: a map that
  // re-framed itself every time a page arrived would move under the hand of
  // someone reading it.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || fittedRef.current || placed.length === 0) return;
    fittedRef.current = true;
    const bounds = new mapboxgl.LngLatBounds();
    for (const p of placed) bounds.extend([p.coords.lng, p.coords.lat]);
    map.fitBounds(bounds, { padding: 80, maxZoom: 11, duration: 900 });
  }, [placed]);

  // The pulse on a job that has just been paged: a ring that grows out of the
  // marker and fades, once a second, for two minutes. Driven by paint properties
  // rather than a DOM marker so it survives clustering and costs one layer.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || freshKeys.size === 0) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    let frame = 0;
    const step = () => {
      const phase = (performance.now() % 1600) / 1600;
      if (map.getLayer(LYR.pulse)) {
        map.setPaintProperty(LYR.pulse, "circle-radius", 8 + phase * 30);
        map.setPaintProperty(LYR.pulse, "circle-stroke-opacity", 0.85 * (1 - phase));
      }
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [freshKeys]);

  // Heat on/off, and which job is ringed.
  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.getLayer(LYR.heat)) return;
    map.setLayoutProperty(LYR.heat, "visibility", heat && weatherMode === "off" ? "visible" : "none");
  }, [heat, weatherMode]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.getLayer(LYR.weatherOuter)) return;
    const show = weatherMode !== "off";
    for (const id of [...WEATHER_SURFACE_LAYERS, LYR.weatherStation, LYR.weatherSelected]) {
      map.setLayoutProperty(id, "visibility", show ? "visible" : "none");
    }
    if (show) {
      const color = weatherColor(weatherMode);
      for (const id of WEATHER_SURFACE_LAYERS) map.setPaintProperty(id, "fill-color", color);
    } else {
      selectWeather(null);
    }
  }, [weatherMode]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.getLayer(LYR.selected)) return;
    // "" is a key nothing can have — the filter's "select none".
    map.setFilter(LYR.selected, ["==", ["get", "key"], selectedKey ?? ""]);
  }, [selectedKey]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || !map.getLayer(LYR.weatherSelected)) return;
    map.setFilter(LYR.weatherSelected, ["==", ["get", "id"], selectedWeatherId ?? ""]);
  }, [selectedWeatherId]);

  useEffect(() => {
    const map = mapRef.current;
    if (!map || appliedStyle.current === basemap) return;
    appliedStyle.current = basemap;
    try {
      map.setStyle(STYLES[basemap]);
    } catch {
      setMapFailed(true);
    }
  }, [basemap]);

  // Opening a job from a toast (or from a card that's already open) brings the
  // map to it rather than leaving you to find the ring.
  const focusJob = useCallback((key: string) => {
    openCard(key);
    const map = mapRef.current;
    const target = placedRef.current.get(key);
    if (!map || !target) return;
    const point = target.precision === "exact" ? target.coords : scatter(key, target.coords);
    map.easeTo({
      center: [point.lng, point.lat],
      zoom: Math.max(map.getZoom(), 12),
      duration: 800,
    });
  }, []);

  const fitAll = useCallback(() => {
    const map = mapRef.current;
    if (!map) return;
    const points = placedRef.current;
    if (points.size === 0) {
      map.easeTo({ center: HOME.center, zoom: HOME.zoom, duration: 600 });
      return;
    }
    const bounds = new mapboxgl.LngLatBounds();
    for (const p of points.values()) bounds.extend([p.coords.lng, p.coords.lat]);
    map.fitBounds(bounds, { padding: 80, maxZoom: 11, duration: 700 });
  }, []);

  /** Let the next set of points re-frame the map. */
  const refit = useCallback(() => { fittedRef.current = false; }, []);

  return { mapFailed, focusJob, fitAll, refit };
}
