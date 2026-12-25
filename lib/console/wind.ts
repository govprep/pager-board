export type WindObservation = {
  id: string;
  name: string;
  lat: number;
  lon: number;
  observedAt: string;
  speedKmh: number;
  gustKmh: number | null;
  fromDegrees: number | null;
};

export type MapWindObservation = WindObservation & { mapLabel: string };

export const windObservationMaxAgeMinutes = (site: Pick<WindObservation, "id">) =>
  site.id === "073138" || site.id === "073142" ? 72 * 60 : 45;

// A small regional set keeps the live map readable at TV distance. The first
// two stations are always selected first when they have a recent wind report.
const mapStations = [
  { label: "Camden", match: /\bcamden\b/i },
  { label: "High Range", match: /\bhigh range\b/i },
  { label: "Moss Vale", match: /\bmoss vale\b/i },
  { label: "Goulburn Airport", match: /\bgoulburn airport\b/i },
  { label: "Young Airport", match: /\byoung airport\b/i },
  { label: "Cootamundra Airport", match: /\bcootamundra airport\b/i },
  { label: "Nowra", match: /\bnowra\b/i },
  { label: "Wollongong", match: /\bwollongong\b/i },
  { label: "Sydney Airport", match: /\bsydney airport\b/i },
  { label: "Terrey Hills", match: /\bterrey hills\b/i },
  { label: "Penrith", match: /\bpenrith\b/i },
  { label: "Katoomba", match: /\bkatoomba\b/i },
  { label: "Lithgow area", match: /\bmarrangaroo\b/i },
  { label: "Bathurst Airport", match: /\bbathurst airport\b/i },
  { label: "Orange Airport", match: /\borange airport\b/i },
  { label: "Gosford", match: /\bgosford\b/i },
  { label: "Cessnock", match: /\bcessnock\b/i },
  { label: "Newcastle", match: /\bnewcastle nobbys\b/i },
] as const;

export function selectMapWindObservations(sites: WindObservation[]): MapWindObservation[] {
  const selected = new Set<string>();
  return mapStations.flatMap(({ label, match }) => {
    const site = sites.filter(item => !selected.has(item.id) && match.test(item.name))
      .sort((a, b) => Date.parse(b.observedAt) - Date.parse(a.observedAt))[0];
    if (!site) return [];
    selected.add(site.id);
    return [{ ...site, mapLabel: label }];
  });
}

const directions = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const decode = (value: string) => value.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code))).replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&apos;/g, "'");
const attributes = (tag: string) => Object.fromEntries([...tag.matchAll(/([\w-]+)="([^"]*)"/g)].map(match => [match[1], decode(match[2])]));
const finite = (value: string | undefined) => value != null && value.trim() !== "" && Number.isFinite(Number(value)) ? Number(value) : null;

/** Pick the newest wind reading from a BoM station's 72-hour JSON product. */
export function parseHistoricalWindObservation(payload: unknown, id: string): WindObservation | null {
  const data = (payload as { observations?: { data?: unknown } } | null)?.observations?.data;
  if (!Array.isArray(data)) return null;
  let latest: WindObservation | null = null;
  for (const value of data) {
    if (!value || typeof value !== "object") continue;
    const row = value as Record<string, unknown>;
    const date = String(row.aifstime_utc ?? "").match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
    if (!date) continue;
    const time = Date.parse(`${date[1]}-${date[2]}-${date[3]}T${date[4]}:${date[5]}:${date[6]}Z`);
    const lat = finite(String(row.lat ?? "")), lon = finite(String(row.lon ?? ""));
    const speedKmh = finite(String(row.wind_spd_kmh ?? ""));
    if (!Number.isFinite(time) || lat == null || lon == null || speedKmh == null || speedKmh < 0) continue;
    const observedAt = new Date(time).toISOString();
    if (latest && observedAt <= latest.observedAt) continue;
    const gust = finite(String(row.gust_kmh ?? ""));
    const degrees = finite(String(row.wind_dir_deg ?? ""));
    const directionIndex = directions.indexOf(String(row.wind_dir ?? "").toUpperCase());
    latest = {
      id, name: typeof row.name === "string" ? row.name : "BoM station", lat, lon, observedAt, speedKmh,
      gustKmh: gust != null && gust >= 0 ? gust : null,
      fromDegrees: speedKmh === 0 ? null : degrees != null && degrees >= 0 && degrees <= 360 ? degrees : directionIndex >= 0 ? directionIndex * 22.5 : null,
    };
  }
  return latest;
}

/** Parse BoM's IDN60920 station product, using only the latest period at each site. */
export function parseWindObservations(xml: string): WindObservation[] {
  if (!/<observations\b/.test(xml)) throw new Error("Unexpected BoM observation product");
  const sites: WindObservation[] = [];
  for (const station of xml.matchAll(/<station\b([^>]*)>([\s\S]*?)<\/station>/g)) {
    const info = attributes(station[1]);
    const lat = finite(info.lat), lon = finite(info.lon);
    if (lat == null || lon == null) continue;
    let latest: WindObservation | null = null;
    for (const period of station[2].matchAll(/<period\b([^>]*)>([\s\S]*?)<\/period>/g)) {
      const time = attributes(period[1])["time-utc"];
      const observedAt = time && Number.isFinite(Date.parse(time)) ? new Date(time).toISOString() : null;
      if (!observedAt || (latest && observedAt <= latest.observedAt)) continue;
      const values: Record<string, string> = {};
      for (const element of period[2].matchAll(/<element\b([^>]*)>([^<]*)<\/element>/g)) {
        const kind = attributes(element[1]).type;
        if (kind) values[kind] = decode(element[2].trim());
      }
      const speedKmh = finite(values.wind_spd_kmh);
      if (speedKmh == null || speedKmh < 0) continue;
      const degrees = finite(values.wind_dir_deg);
      const directionIndex = directions.indexOf((values.wind_dir || "").toUpperCase());
      const fromDegrees = speedKmh === 0 ? null : degrees != null && degrees >= 0 && degrees <= 360 ? degrees : directionIndex >= 0 ? directionIndex * 22.5 : null;
      const gust = finite(values.gust_kmh);
      latest = {
        id: info["bom-id"] || info["wmo-id"] || `${lat},${lon}`,
        name: info.description || info["stn-name"] || info.name || "BoM station",
        lat, lon, observedAt, speedKmh,
        gustKmh: gust != null && gust >= 0 ? gust : null,
        fromDegrees,
      };
    }
    if (latest) sites.push(latest);
  }
  return sites;
}
