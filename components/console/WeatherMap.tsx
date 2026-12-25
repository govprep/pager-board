"use client";

import { useEffect, useRef, useState } from "react";
import mapboxgl from "mapbox-gl";
import "mapbox-gl/dist/mapbox-gl.css";
import { STYLES } from "@/components/map/style";
import { isOld } from "@/lib/console/display";
import { FLASH_HISTORY_MS } from "@/lib/console/lightning";
import { geoToMapPercent, mapboxZoom, mapCenter, radarImagePlacement } from "@/lib/console/radar-geo";
import type { DashboardData } from "@/lib/console/types";
import { windObservationMaxAgeMinutes } from "@/lib/console/wind";
import { stamp } from "./parts";
import { useLightning, useRadar, useWind } from "./use-map-feeds";

const at = (lat: number, lon: number) => {
  const { left, top } = geoToMapPercent(lat, lon);
  return { left: `${left}%`, top: `${top}%` };
};
const onMap = (lat: number, lon: number) => {
  const { left, top } = geoToMapPercent(lat, lon);
  return left >= 0 && left <= 100 && top >= 0 && top <= 100;
};
const percent = (box: typeof radarImagePlacement) => ({ left: `${box.left}%`, top: `${box.top}%`, width: `${box.width}%`, height: `${box.height}%` });
const speed = (value: number | null) => value == null ? "–" : String(Math.round(value));

/**
 * The land under the weather. The view never moves, so everything over it is
 * placed by percentage and doesn't need the map: if Mapbox fails, rain and wind
 * are still drawn, on black.
 */
function BaseMap() {
  const container = useRef<HTMLDivElement>(null);
  const token = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;
  useEffect(() => {
    const el = container.current;
    if (!token || !el) return;
    mapboxgl.accessToken = token;
    let map: mapboxgl.Map;
    try {
      map = new mapboxgl.Map({
        container: el, style: STYLES.dark, projection: "mercator", interactive: false,
        center: [mapCenter.lon, mapCenter.lat], zoom: mapboxZoom(el.clientWidth || 1152),
      });
    } catch {
      return;
    }
    // Also how it finds its size after being built while its tab was hidden.
    const resized = new ResizeObserver(() => {
      if (!el.clientWidth) return;
      map.resize();
      map.jumpTo({ center: [mapCenter.lon, mapCenter.lat], zoom: mapboxZoom(el.clientWidth) });
    });
    resized.observe(el);
    return () => { resized.disconnect(); map.remove(); };
  }, [token]);
  return <div className="weather-base" ref={container} />;
}

export default function WeatherMap({ station, now }: { station: DashboardData["station"]; now: number }) {
  const radar = useRadar(), wind = useWind(), lightning = useLightning();
  const [index, setIndex] = useState(0);
  const [still] = useState(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches);

  const count = radar.frames.length;
  const last = count - 1;
  const current = still ? last : Math.min(index, last);
  useEffect(() => {
    if (still || count < 2) return;
    // Rests on the newest before going round again.
    const timer = setTimeout(() => setIndex((current + 1) % count), current === last ? 1500 : 550);
    return () => clearTimeout(timer);
  }, [radar.frames, current, count, last, still]);

  const latest = radar.frames.at(-1);
  // Yesterday's rain on the map is worse than none.
  const expired = latest !== undefined && isOld(latest.observedAt, now, 60);
  const frame = expired ? undefined : radar.frames[current];
  const radarState = expired ? "unavailable" : radar.status === "live" && isOld(latest?.observedAt ?? null, now, 20) ? "stale" : radar.status;
  const sites = wind.sites.filter((site) => !isOld(site.observedAt, now, Math.max(90, windObservationMaxAgeMinutes(site))));
  const lightningState = lightning.status === "live" && isOld(lightning.checkedAt, now, 8) ? "stale" : lightning.status;
  const flashes = lightning.flashes.filter((flash) => Date.parse(flash.observedAt) >= now - FLASH_HISTORY_MS && onMap(flash.lat, flash.lon));
  const drawn = [...flashes].sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt)).slice(0, 250);
  const source = radar.source === "bom" ? `BoM ${station.radarName}` : "Xweather";

  return (
    <section className="console-panel weather-map-panel">
      <header>
        <h2>Rain, wind and lightning</h2>
        <span className={`feed-status ${radarState}`}>
          {radarState === "loading" ? "Loading radar…" : radarState === "unavailable" ? "Radar unavailable"
            : `${radarState === "stale" ? "Stale · " : ""}${source}`}
        </span>
      </header>
      <div className="weather-map-fit">
        <div className="weather-map" role="group" aria-label="Weather map, from the Southern Highlands to the Hunter">
          <BaseMap />
          <div className="weather-over">
            {frame && (
              <img src={frame.url} alt={`Rain radar at ${stamp(frame.observedAt, now)}`}
                style={radar.source === "bom" ? percent(radarImagePlacement) : { inset: 0, width: "100%", height: "100%" }} />
            )}
            {drawn.map((flash) => (
              <svg key={flash.id} className={now - Date.parse(flash.observedAt) < 5 * 60_000 ? "strike fresh" : "strike"}
                style={at(flash.lat, flash.lon)} viewBox="0 0 24 24" aria-hidden="true">
                <path d="M13 2 4 14h7l-1 8 9-12h-7z" fill="currentColor" />
              </svg>
            ))}
            <span className="station-mark" style={at(station.lat, station.lon)}>Picton</span>
            {sites.map((site) => {
              const old = isOld(site.observedAt, now, 45);
              const words = `${site.mapLabel}: wind ${Math.round(site.speedKmh)} km/h, gust ${site.gustKmh == null ? "not reported" : `${Math.round(site.gustKmh)} km/h`}, at ${stamp(site.observedAt, now)}`;
              return (
                <div key={site.id} className={old ? "wind-puck old" : "wind-puck"} style={at(site.lat, site.lon)} role="img" aria-label={words} title={words}>
                  {speed(site.speedKmh)}/{speed(site.gustKmh)}
                  {site.fromDegrees != null && (
                    <span className="wind-arrow" style={{ transform: `rotate(${site.fromDegrees + 180}deg)` }}>
                      <svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="m12 3 8 14H4z" /></svg>
                    </span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <footer className="map-key">
        <span>{frame ? `${radar.source === "xweather" ? "About " : ""}${stamp(frame.observedAt, now)}${count > 1 ? ` · ${current + 1}/${count}` : ""}` : "No radar image"}</span>
        <span className="rain-key">Light <i /><i /><i /><i /><i /><i /><i /> Heavy</span>
        <span>Wind / gust km/h · {wind.status === "live" ? `${sites.length} BoM stations` : wind.status}</span>
        <span className="strike-key">{lightningState === "live" ? `${flashes.length} lightning ${flashes.length === 1 ? "flash" : "flashes"} within 40 km in 30 min` : `Lightning ${lightningState}`}</span>
      </footer>
    </section>
  );
}
