import type { ExpressionSpecification } from "mapbox-gl";
import type { Coords } from "./types";
import { typeClass, type Entry } from "./entries";
import type { CurrentFireWeatherStation } from "./fire-weather-observations";

// The live map's points: what a job or a weather station looks like as GeoJSON.
// Pure, and free of Mapbox at runtime, so it can be tested without a browser.

// Dot colours, keyed by the same classes the board's type tags use
// (lib/entries.ts) so a fire is red in both places.
//
// Automatic alarms are the one departure. On the board they're a grey chip,
// which is right in a list — an AFA is the least of the traffic. On a black map
// grey reads as "switched off", and AFAs are a large share of what's on screen,
// so they take a colour of their own here.
export const TYPE_COLOR: Record<string, string> = {
  fire: "#ef4444",
  rescue: "#fb923c",
  hazmat: "#facc15",
  medical: "#4ade80",
  storm: "#38bdf8",
  afa: "#a78bfa",
  default: "#94a3b8",
};

// What colour a cluster wears: the worst thing in it. `fires` and `rescues` are
// counted by the source itself (clusterProperties, components/map/job-layers.ts) as the points are
// grouped, so this costs nothing at draw time.
export const CLUSTER_TINT: ExpressionSpecification = [
  "case",
  [">", ["get", "fires"], 0], TYPE_COLOR.fire,
  [">", ["get", "rescues"], 0], TYPE_COLOR.rescue,
  "#cbd5e1",
];

// One job, placed. `precision` is how much the position is worth: "exact" came
// off the page, the other two were looked up from text.
export type Placed = {
  entry: Entry;
  coords: Coords;
  precision: "exact" | "station" | "address";
  /** What to call the place on the card — the address, or the station suburb. */
  place: string;
};

export type JobFeature = {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: Record<string, string | number | boolean>;
};

export type WeatherFeature = {
  type: "Feature";
  geometry: { type: "Point"; coordinates: [number, number] };
  properties: Record<string, string | number | boolean>;
};

export function weatherFeature(station: CurrentFireWeatherStation, snapshotStale = false): WeatherFeature {
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [station.lng, station.lat] },
    properties: {
      id: station.id,
      maxFbi: station.maxFbi ?? -1,
      maxFdr: station.maxFdr ?? -1,
      old: station.olderThan30Min || snapshotStale,
      incomplete: station.incomplete,
    },
  };
}

// A stable, small offset for a job we only know the suburb of.
//
// Every FRNSW job in Queanbeyan geocodes to the *same* point, so a busy suburb
// stacks four markers into one and the count on screen is a lie. Fanning them
// out by a couple of hundred metres tells the truth better than stacking does —
// these markers already say "somewhere around here" — and being a hash of the
// job's own key rather than a random number, a job doesn't hop about between
// renders.
export function scatter(key: string, coords: Coords): Coords {
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  const angle = ((hash >>> 0) % 360) * (Math.PI / 180);
  // 60–260 m, expressed in degrees at NSW latitudes.
  const metres = 60 + ((hash >>> 9) % 200);
  const dLat = (metres * Math.cos(angle)) / 111_320;
  const dLng = (metres * Math.sin(angle)) / (111_320 * Math.cos((coords.lat * Math.PI) / 180));
  return { lng: coords.lng + dLng, lat: coords.lat + dLat };
}

// What a click hands back.
//
// mapbox-gl types its features as extending GeoJSON.Feature, and @types/geojson
// isn't a dependency here, so the inherited members aren't visible to
// TypeScript at all. Rather than widen every handler, the two fields actually
// read are named once and the feature is passed through this.
type ClickedFeature = {
  properties?: Record<string, unknown>;
  geometry?: { coordinates?: [number, number] };
};

export function clicked(feature: unknown): ClickedFeature | undefined {
  return feature as ClickedFeature | undefined;
}

export function featureFor(placed: Placed, now: number, windowMs: number, fresh: boolean): JobFeature {
  const { entry, coords, precision } = placed;
  const started = new Date(entry.inc.receivedAt).getTime();
  const age = Math.max(0, now - started);
  const point = precision === "exact" ? coords : scatter(entry.key, coords);
  return {
    type: "Feature",
    geometry: { type: "Point", coordinates: [point.lng, point.lat] },
    properties: {
      key: entry.key,
      cls: typeClass(entry.inc.type),
      color: TYPE_COLOR[typeClass(entry.inc.type)] ?? TYPE_COLOR.default,
      precision,
      fresh,
      // Newest jobs burn hottest, so the heat map of a 24-hour window still
      // shows where the last hour was rather than an even wash over the day.
      weight: Math.max(0.2, 1 - age / windowMs),
      label: entry.inc.type ? entry.inc.type.toUpperCase() : entry.inc.incidentNo,
    },
  };
}
