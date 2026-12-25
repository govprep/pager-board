import type mapboxgl from "mapbox-gl";
import type { FireWeatherCoverage } from "@/lib/fire-weather-coverage";
import { weatherFillOpacity } from "@/lib/fire-weather-map-style";
import type { WeatherFeature } from "@/lib/map-features";
import { AFDRS, weatherColor, type WeatherMode } from "@/lib/map-weather";
import { LYR, SRC } from "./style";

// The fire-weather sources, surface and station badges.

const WEATHER_BADGE_IDS = AFDRS.map((_, index) => `fire-weather-badge-${index}`);
const WEATHER_BADGE_UNAVAILABLE = "fire-weather-badge-unavailable";
const WEATHER_BADGE_SELECTED = "fire-weather-badge-selected";

function weatherBadgeImage(border: string, selected = false): ImageData {
  const size = selected ? 72 : 64;
  const inset = selected ? 5 : 6;
  const radius = selected ? 16 : 14;
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Unable to draw fire weather badge");

  context.beginPath();
  context.roundRect(inset, inset, size - inset * 2, size - inset * 2, radius);
  context.fillStyle = "rgba(8, 12, 20, 0.96)";
  context.fill();
  context.strokeStyle = border;
  context.lineWidth = selected ? 5 : 6;
  context.stroke();
  return context.getImageData(0, 0, size, size);
}

function installWeatherBadgeImages(map: mapboxgl.Map): void {
  AFDRS.forEach((rating, index) => {
    const id = WEATHER_BADGE_IDS[index];
    if (!map.hasImage(id)) map.addImage(id, weatherBadgeImage(rating.color), { pixelRatio: 2 });
  });
  if (!map.hasImage(WEATHER_BADGE_UNAVAILABLE)) {
    map.addImage(WEATHER_BADGE_UNAVAILABLE, weatherBadgeImage("#64748b"), { pixelRatio: 2 });
  }
  if (!map.hasImage(WEATHER_BADGE_SELECTED)) {
    map.addImage(WEATHER_BADGE_SELECTED, weatherBadgeImage("#ffffff", true), { pixelRatio: 2 });
  }
}
export function installWeatherLayers(
  map: mapboxgl.Map,
  weatherData: { type: "FeatureCollection"; features: WeatherFeature[] },
  weatherCoverage: FireWeatherCoverage,
  mode: WeatherMode,
): void {
  installWeatherBadgeImages(map);
  if (!map.getSource(SRC.weather)) {
    map.addSource(SRC.weather, { type: "geojson", data: weatherData });
  }
  if (!map.getSource(SRC.weatherCoverage)) {
    map.addSource(SRC.weatherCoverage, { type: "geojson", data: weatherCoverage });
  }

  // Three nested, physical-distance bands communicate diminishing confidence.
  // Their polygons are already clipped to land and to the station's nearest-
  // neighbour cell by the feeder, so rendering stays cheap on every browser.
  if (!map.getLayer(LYR.weatherOuter)) {
    map.addLayer({
      id: LYR.weatherOuter,
      type: "fill",
      source: SRC.weatherCoverage,
      maxzoom: 9.6,
      filter: ["==", ["get", "radiusKm"], 60],
      paint: {
        "fill-color": weatherColor(mode),
        "fill-opacity": weatherFillOpacity(0.12),
        "fill-antialias": false,
      },
    });
    map.addLayer({
      id: LYR.weatherMiddle,
      type: "fill",
      source: SRC.weatherCoverage,
      maxzoom: 9.6,
      filter: ["==", ["get", "radiusKm"], 40],
      paint: {
        "fill-color": weatherColor(mode),
        "fill-opacity": weatherFillOpacity(0.16),
        "fill-antialias": false,
      },
    });
    map.addLayer({
      id: LYR.weatherCore,
      type: "fill",
      source: SRC.weatherCoverage,
      maxzoom: 9.6,
      filter: ["==", ["get", "radiusKm"], 20],
      paint: {
        "fill-color": weatherColor(mode),
        "fill-opacity": weatherFillOpacity(0.24),
        "fill-antialias": false,
      },
    });
  }

  // A job is a circle; a weather station is a square badge. Icon and number
  // share one symbol layer, so collision handling never leaves an unexplained
  // coloured square behind after hiding its value.
  if (!map.getLayer(LYR.weatherStation)) {
    map.addLayer({
      id: LYR.weatherStation,
      type: "symbol",
      source: SRC.weather,
      minzoom: 5.2,
      layout: {
        "icon-image": [
          "case",
          ["any", ["<", ["get", "maxFbi"], 0], ["==", ["get", "old"], true]],
          WEATHER_BADGE_UNAVAILABLE,
          [
            "match", ["get", "maxFdr"],
            0, WEATHER_BADGE_IDS[0],
            1, WEATHER_BADGE_IDS[1],
            2, WEATHER_BADGE_IDS[2],
            3, WEATHER_BADGE_IDS[3],
            4, WEATHER_BADGE_IDS[4],
            WEATHER_BADGE_UNAVAILABLE,
          ],
        ],
        "icon-size": ["interpolate", ["linear"], ["zoom"], 5.2, 0.72, 9, 0.88, 13, 1],
        "icon-allow-overlap": false,
        "icon-optional": false,
        "text-field": [
          "case",
          ["any", ["<", ["get", "maxFbi"], 0], ["==", ["get", "old"], true]],
          "–",
          ["to-string", ["get", "maxFbi"]],
        ],
        "text-size": ["interpolate", ["linear"], ["zoom"], 5.2, 11, 9, 14, 13, 16],
        "text-font": ["DIN Pro Bold", "Arial Unicode MS Bold"],
        "text-allow-overlap": false,
        "text-optional": false,
        "symbol-sort-key": [
          "case",
          ["==", ["get", "old"], true], 1000,
          ["*", ["get", "maxFbi"], -1],
        ],
      },
      paint: {
        "text-color": "#ffffff",
        "text-halo-color": "rgba(0,0,0,0.8)",
        "text-halo-width": 0.6,
      },
    });
  }

  if (!map.getLayer(LYR.weatherSelected)) {
    map.addLayer({
      id: LYR.weatherSelected,
      type: "symbol",
      source: SRC.weather,
      minzoom: 5.2,
      filter: ["==", ["get", "id"], ""],
      layout: {
        "icon-image": WEATHER_BADGE_SELECTED,
        "icon-size": ["interpolate", ["linear"], ["zoom"], 5.2, 0.72, 9, 0.88, 13, 1],
        "icon-allow-overlap": true,
        "icon-ignore-placement": true,
        "text-field": [
          "case",
          ["any", ["<", ["get", "maxFbi"], 0], ["==", ["get", "old"], true]],
          "–",
          ["to-string", ["get", "maxFbi"]],
        ],
        "text-size": ["interpolate", ["linear"], ["zoom"], 5.2, 11, 9, 14, 13, 16],
        "text-font": ["DIN Pro Bold", "Arial Unicode MS Bold"],
        "text-allow-overlap": true,
        "text-ignore-placement": true,
      },
      paint: {
        "text-color": "#ffffff",
        "text-halo-color": "rgba(0,0,0,0.8)",
        "text-halo-width": 0.6,
      },
    });
  }
}
