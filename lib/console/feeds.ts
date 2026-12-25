import "server-only";
import { supabase } from "@/lib/supabase";
import { FIRE_WEATHER_BUCKET, FIRE_WEATHER_OBJECT, parseStoredFireWeatherSnapshot } from "@/lib/fire-weather-snapshot";
import { cached } from "./cache";
import { OUTLOOK_OBJECT, parseStoredOutlook } from "./outlook";
import { rfsTime } from "./rfs-time";
import { STATION } from "./station";
import type { DashboardData, Feed, FireWeatherObservation, FireWeatherRating, ForecastPoint, Incident, Observation, Outlook, RfsFireDanger } from "./types";

// Everything the console shows except the map's layers. One feed failing is that
// feed's own status, never a failed request: the rest of the wall stays up.

type Recordish = Record<string, unknown>;
const asObject = (value: unknown): Recordish => value && typeof value === "object" && !Array.isArray(value) ? value as Recordish : {};
const asArray = (value: unknown): unknown[] => value == null ? [] : Array.isArray(value) ? value : [value];
const str = (value: unknown): string => value == null ? "" : typeof value === "object" ? str(asObject(value)["#text"]) : String(value).trim();
const num = (value: unknown): number | null => { const n = Number(str(value).replace(/%$/, "")); return value == null || value === "" || !Number.isFinite(n) ? null : n; };
const iso = (value: unknown): string | null => {
  const raw = str(value);
  if (/^\d{13}$/.test(raw)) return new Date(Number(raw)).toISOString();
  const stamp = /^\d{14}$/.test(raw) ? `${raw.slice(0, 4)}-${raw.slice(4, 6)}-${raw.slice(6, 8)}T${raw.slice(8, 10)}:${raw.slice(10, 12)}:${raw.slice(12, 14)}Z` : raw;
  const d = new Date(stamp);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};
const textOf = (obj: Recordish, keys: string[]) => keys.map(key => str(obj[key])).find(Boolean) || "";
const empty = <T>(source: string, url: string, data: T, message: string): Feed<T> => ({ status: "unavailable", updatedAt: null, source, url, data, message });
const live = <T>(source: string, url: string, data: T, updatedAt?: string | null): Feed<T> => ({ status: "live", updatedAt: updatedAt || new Date().toISOString(), source, url, data });

async function get(url: string) {
  // no-store: Next's data cache would answer the first request after a quiet spell
  // with an old copy, which would then be shown as just checked. See cache.ts.
  const response = await fetch(url, { headers: { "User-Agent": "incident-console/1.0" }, cache: "no-store", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response;
}

function locationOf(feature: Recordish): { lat: number | null; lon: number | null } {
  const geometry = asObject(feature.geometry);
  let point = asArray(geometry.coordinates);
  while (point.length && Array.isArray(point[0])) point = asArray(point[0]);
  return { lon: num(point[0]), lat: num(point[1]) };
}

function rfsLocationOf(feature: Recordish): { lat: number | null; lon: number | null } {
  const geometry = asObject(feature.geometry);
  const nested = asArray(geometry.geometries).map(asObject);
  const point = nested.find(item => str(item.type).toLowerCase() === "point");
  if (point) return locationOf({ geometry: point });
  if (nested.length) return rfsLocationOf({ geometry: nested[0] });
  return locationOf(feature);
}

function rfsDescription(raw: string) {
  const values: Record<string, string> = {};
  for (const part of raw.split(/<br\s*\/?\s*>/i)) {
    const match = part.replace(/<[^>]+>/g, "").match(/^\s*([^:]+):\s*(.*?)\s*$/);
    if (match) values[match[1].trim().toLowerCase()] = match[2].trim();
  }
  return values;
}

async function observation(): Promise<Feed<Observation | null>> {
  const url = `https://www.bom.gov.au/fwo/${STATION.observationProduct}/${STATION.observationProduct}.${STATION.observationStation}.json`;
  try {
    const root = await (await get(url)).json();
    const rows = asArray(asObject(asObject(root).observations).data).map(asObject);
    if (!rows.length) throw new Error("No observations in BoM response");
    const latest = rows[0];
    const observedAt = iso(latest.aifstime_utc);
    if (!observedAt || Date.now() - new Date(observedAt).getTime() > 2 * 60 * 60_000) throw new Error("BoM observation is over two hours old");
    return live("BoM observations", url, {
      temperature: num(latest.air_temp), apparent: num(latest.apparent_t), humidity: num(latest.rel_hum),
      windKmh: num(latest.wind_spd_kmh), windDirection: str(latest.wind_dir) || null,
      gustKmh: num(latest.gust_kmh), rainSince9am: num(latest.rain_trace), pressure: num(latest.press_msl),
      history: rows.filter((row, i) => i % 2 === 0 && num(row.air_temp) != null).slice(0, 24).reverse().map(row => ({ time: str(row.local_date_time_full || row.aifstime_utc), temperature: num(row.air_temp)! })),
    }, observedAt);
  } catch (error) { return empty("BoM observations", url, null, String(error)); }
}

async function weatherForecast(): Promise<Feed<ForecastPoint[]>> {
  const url = `https://api.open-meteo.com/v1/forecast?latitude=${STATION.lat}&longitude=${STATION.lon}&hourly=temperature_2m,relative_humidity_2m,wind_speed_10m,wind_gusts_10m,wind_direction_10m,precipitation&timezone=GMT&timeformat=unixtime&forecast_days=2`;
  try {
    const payload = asObject(await (await get(url)).json());
    const hourly = asObject(payload.hourly);
    const times = asArray(hourly.time);
    const fields = ["temperature_2m", "relative_humidity_2m", "wind_speed_10m", "wind_gusts_10m", "wind_direction_10m", "precipitation"];
    if (!times.length || fields.some(field => !Array.isArray(hourly[field]) || (hourly[field] as unknown[]).length !== times.length)) throw new Error("Incomplete hourly forecast");
    const points = times.map((time, i) => {
      const seconds = num(time);
      if (seconds == null) throw new Error("Invalid forecast time");
      return { time: new Date(seconds * 1000).toISOString(), temperature: num(asArray(hourly.temperature_2m)[i]), humidity: num(asArray(hourly.relative_humidity_2m)[i]), windKmh: num(asArray(hourly.wind_speed_10m)[i]), gustKmh: num(asArray(hourly.wind_gusts_10m)[i]), windDirection: num(asArray(hourly.wind_direction_10m)[i]), rain: num(asArray(hourly.precipitation)[i]) };
    });
    return live("Open-Meteo best-match forecast", url, points);
  } catch (error) { return empty("Open-Meteo best-match forecast", url, [], String(error)); }
}

async function stored(object: string): Promise<unknown> {
  const { data, error } = await supabase.storage.from(FIRE_WEATHER_BUCKET).download(object);
  if (error) throw error;
  return JSON.parse(await data.text());
}

const FEEDER_SILENT_MS = 3 * 60 * 60_000;
const outlookUrl = "https://reg.bom.gov.au/fwo/reg/IDN10026.html";
async function fireDanger(): Promise<Feed<Outlook | null>> {
  try {
    const outlook = parseStoredOutlook(await stored(OUTLOOK_OBJECT));
    if (!outlook) throw new Error("Stored outlook is invalid");
    const { forecast, entries, fetchedAt } = outlook;
    const feed = live("BoM IDN10026", outlookUrl, { ...forecast, entries }, forecast.issuedAt);
    return Date.now() - Date.parse(fetchedAt) > FEEDER_SILENT_MS ? { ...feed, status: "stale" } : feed;
  } catch (error) { return empty("BoM IDN10026", outlookUrl, null, String(error)); }
}

const afdrsUrl = "https://reg.bom.gov.au/reguser/by_prod/afdrs/#/nsw/fire-weather-observations";
const fdrRatings: FireWeatherRating[] = ["No rating", "Moderate", "High", "Extreme", "Catastrophic"];
const localStations = ["Moss Vale", "High Range (Wanganderry)", "Camden"];
async function fireObservations(): Promise<Feed<FireWeatherObservation[]>> {
  try {
    const snapshot = parseStoredFireWeatherSnapshot(await stored(FIRE_WEATHER_OBJECT));
    if (!snapshot) throw new Error("Stored observations are invalid");
    const observations = localStations.flatMap((station): FireWeatherObservation[] => {
      const found = snapshot.stations.find(item => [item.description, item.name].some(name => name?.toLowerCase() === station.toLowerCase()));
      return found ? [{ station, fbi: found.maxFbi, rating: found.maxFdr == null ? null : fdrRatings[found.maxFdr] ?? null, observedAt: found.observedAt }] : [];
    });
    if (!observations.length) throw new Error("No local stations in the stored observations");
    return live("BoM AFDRS observations", afdrsUrl, observations, observations.map(item => item.observedAt!).sort().at(-1));
  } catch (error) { return empty("BoM AFDRS observations", afdrsUrl, [], String(error)); }
}

async function rfsIncidents(): Promise<Feed<Incident[]>> {
  const url = "https://www.rfs.nsw.gov.au/feeds/majorIncidents.json";
  try {
    const root = asObject(await (await get(url)).json());
    if (!Array.isArray(root.features)) throw new Error("RFS response has no features array");
    const items = asArray(root.features).map(asObject).map(feature => {
      const p = asObject(feature.properties);
      const { lat, lon } = rfsLocationOf(feature);
      const details = rfsDescription(str(p.description));
      return {
        id: str(feature.id || p.guid || p.id || `${lat},${lon}`),
        title: textOf(p, ["title", "name", "incidentName"]) || "RFS incident",
        detail: details.status || textOf(p, ["status", "message", "summary"]),
        category: details.type || textOf(p, ["type", "incidentType"]) || "Incident",
        level: textOf(p, ["category", "alertLevel", "alert_level"]) || null,
        location: details.location || details["council area"] || textOf(p, ["location", "councilArea", "lga", "district"]),
        councilArea: details["council area"] || textOf(p, ["councilArea", "lga"]) || null,
        sizeHa: (() => { const size = details.size?.replace(/,/g, "").match(/^([\d.]+)\s*ha\b/i); return size ? Number(size[1]) : null; })(),
        updatedAt: rfsTime(str(p.pubDate)),
        lat, lon,
      } satisfies Incident;
    });
    return live("NSW RFS", url, items, new Date().toISOString());
  } catch (error) { return empty("NSW RFS", url, [], String(error)); }
}

const ratingNames: Record<string, FireWeatherRating> = { NONE: "No rating", "NO RATING": "No rating", MODERATE: "Moderate", HIGH: "High", EXTREME: "Extreme", CATASTROPHIC: "Catastrophic" };
const publishedRating = (raw: unknown): FireWeatherRating => {
  const rating = ratingNames[str(raw).toUpperCase()];
  if (!rating) throw new Error(`Unrecognised RFS fire danger rating: ${str(raw)}`);
  return rating;
};

async function rfsFireDanger(): Promise<Feed<RfsFireDanger[]>> {
  const url = "https://www.rfs.nsw.gov.au/feeds/fdrToban.xml";
  try {
    const xml = await (await get(url)).text();
    const tag = (block: string, name: string) => block.match(new RegExp(`<${name}>([\\s\\S]*?)<\\/${name}>`, "i"))?.[1]?.trim() ?? "";
    const rows = [...xml.matchAll(/<District>([\s\S]*?)<\/District>/gi)].map(match => match[1]);
    if (!rows.length) throw new Error("RFS fire danger response has no districts");
    const data = rows.map(block => ({
      name: tag(block, "Name"),
      councils: tag(block, "Councils").split(";").map(item => item.trim()).filter(Boolean),
      today: publishedRating(tag(block, "DangerLevelToday")),
      tomorrow: publishedRating(tag(block, "DangerLevelTomorrow")),
      banToday: /^(yes|true|1)$/i.test(tag(block, "FireBanToday")),
      banTomorrow: /^(yes|true|1)$/i.test(tag(block, "FireBanTomorrow")),
    } satisfies RfsFireDanger));
    return live("NSW RFS fire danger", url, data);
  } catch (error) { return empty("NSW RFS fire danger", url, [], String(error)); }
}

// A feed that failed is asked again sooner than one that answered.
const ttl = (feed: Feed<unknown>) => feed.status === "unavailable" ? 15_000 : 55_000;
const feeds = {
  observation: cached(observation, ttl),
  weatherForecast: cached(weatherForecast, ttl),
  fireDanger: cached(fireDanger, ttl),
  fireObservations: cached(fireObservations, ttl),
  rfsIncidents: cached(rfsIncidents, ttl),
  rfsFireDanger: cached(rfsFireDanger, ttl),
};

export async function dashboard(): Promise<DashboardData> {
  const [obs, forecast, outlook, local, incidents, declared] = await Promise.all([
    feeds.observation(), feeds.weatherForecast(), feeds.fireDanger(), feeds.fireObservations(), feeds.rfsIncidents(), feeds.rfsFireDanger(),
  ]);
  return {
    generatedAt: new Date().toISOString(),
    station: { lat: STATION.lat, lon: STATION.lon, observationName: STATION.observationName, radarName: STATION.radarName },
    observation: obs, weatherForecast: forecast, fireDanger: outlook, fireObservations: local, rfsIncidents: incidents, rfsFireDanger: declared,
  };
}
