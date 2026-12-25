import type { SupabaseClient } from "@supabase/supabase-js";
import type { IncidentRow } from "./incident-merge";
import { fetchFireWeatherObservations } from "./fire-weather-observations";

// Fire Behaviour Index lookup — attaches the nearest BOM AWS station's current
// primary/secondary FBI to RFS vegetation-fire-type incidents.
//
// Only makes sense for calls where fire weather actually applies (bush, grass,
// scrub, smoke reports, unknown fires) and where we know where the job is.
// FRNSW pages carry no coordinates at all (see lib/parser.ts), so they fall
// out of this for free — the coords check alone is what excludes them.

// BOM refreshes this feed roughly every 10 minutes ("current 10 minute data"),
// so there's no point asking more often than that.
const CACHE_MS = 5 * 60_000;

// A job re-paged to another brigade a minute later reuses the figure already
// on the board rather than recomputing one — the weather hasn't moved, and a
// number that changes on every re-page reads as noisier than it is. Keyed per
// incident_no (see attachFireWeather), not wall-clock since the last BOM
// fetch, so a quiet job's first page after a lull still gets a fresh number.
const THROTTLE_MS = 5 * 60_000;

/** The raw observation values the modal's Weather tab shows. */
export interface FireObservation {
  tempC: number | null;
  humidityPct: number | null;
  windDir: string | null;
  windSpdKmh: number | null;
  windGustKmh: number | null;
  /**
   * What the two ratings are ratings *of*.
   *
   * Primary and secondary are not two places — they're two fuels at the same
   * station, and which two depends entirely on where the station is: Cessnock
   * reads Forest against Shrubland, Wilcannia reads Grassland against Spinifex.
   * Without these the modal shows "23 / 7" and leaves the reader to guess which
   * half applies to the country the job is actually in.
   *
   * `Model` is BOM's fire behaviour model ("Forest", "Grassland") and `Name` the
   * vegetation it stands for ("Swamp forests"). They come off `station_info`
   * rather than the observation, but ride in this blob because `fbi_observation`
   * is jsonb and the schema is applied by hand — see supabase/schema.sql. Older
   * rows simply have no such keys, and read as null.
   */
  primaryFuelModel: string | null;
  primaryFuelName: string | null;
  secondaryFuelModel: string | null;
  secondaryFuelName: string | null;
}

interface Station {
  name: string;
  lat: number;
  lng: number;
  primaryFbi: number;
  secondaryFbi: number;
  /** When this station's reading was taken (unix seconds). */
  observedAtEpoch: number;
  observation: FireObservation;
}

let cache: { at: number; stations: Station[] } | null = null;

// When BOM was last asked, successful or not. The failure paths deliberately
// leave `cache` alone (see getStations), so this is what stops a broken feed
// from being re-fetched on every single batch.
let lastAttempt = 0;

// The BOM request under way, if any, for callers that would rather wait for it
// than be told there's nothing (see joinInFlight).
let inFlight: Promise<Station[]> | null = null;

// Said once per process rather than per lookup.
let warnedUnconfigured = false;

function bomConfigured(): boolean {
  return !!process.env.BOM_USER && !!process.env.BOM_PASS;
}

async function fetchStations(): Promise<Station[]> {
  const current = await fetchFireWeatherObservations();
  return current.flatMap((station) => {
    // Incident enrichment requires a primary figure. Stations without one
    // remain available to the map, but cannot stamp an incident.
    if (station.primary.fbi == null) return [];
    return [{
      name: station.name,
      lat: station.lat,
      lng: station.lng,
      primaryFbi: station.primary.fbi,
      secondaryFbi: station.secondary.fbi ?? station.primary.fbi,
      observedAtEpoch: new Date(station.observedAt).getTime() / 1000,
      observation: {
        tempC: station.tempC,
        humidityPct: station.humidityPct,
        windDir: station.windDir,
        windSpdKmh: station.windSpdKmh,
        windGustKmh: station.windGustKmh,
        primaryFuelModel: station.primary.model,
        primaryFuelName: station.primary.name,
        secondaryFuelModel: station.secondary.model,
        secondaryFuelName: station.secondary.name,
      },
    }];
  });
}

// Best-effort: a fetch failure serves the last good cache (if any) rather than
// blocking ingestion, and an empty result leaves rows on whatever figure they
// already had (see attachFireWeather's fallback).
//
// Nothing here is allowed to fail *silently*. Missing credentials used to
// return an empty list from fetchStations without a word — no throw, no log —
// and the empty result was then stored as though it were a good fetch. The
// whole feature became a no-op that looked exactly like "no fires today": every
// qualifying job got a null FBI and the log said nothing at all. So the two
// empty cases each say so, and neither is written to `cache`, which keeps the
// last good list serving and lets the very next cycle recover.
async function getStations(joinInFlight = false): Promise<Station[]> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.stations;
  if (joinInFlight && inFlight) return inFlight;

  if (!bomConfigured()) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.warn(
        "[fbi] BOM_USER/BOM_PASS not set — no incident will get an FBI. " +
          "Add them to .env.local (see .env.example) and restart the feeder.",
      );
    }
    return [];
  }

  // Rate-limit the *attempt*, not just the success, so a feed that is erroring
  // or answering in a shape we don't recognise isn't hit on every batch.
  if (Date.now() - lastAttempt < CACHE_MS) return cache?.stations ?? [];
  lastAttempt = Date.now();

  inFlight = askBom().finally(() => { inFlight = null; });
  return inFlight;
}

/** One BOM request. Never rejects: failure serves the last good list. */
async function askBom(): Promise<Station[]> {
  try {
    const stations = await fetchStations();
    if (stations.length) {
      cache = { at: Date.now(), stations };
      return stations;
    }
    console.warn(
      "[fbi] BOM returned no usable stations — credentials may be rejected, " +
        "or the feed's fields have changed shape (see fetchStations)",
    );
    return cache?.stations ?? [];
  } catch (err) {
    console.error("[fbi]", (err as Error).message);
    return cache?.stations ?? [];
  }
}

const EARTH_RADIUS_KM = 6371;

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

// Calls fire weather doesn't apply to, even when the type also mentions smoke
// or a vegetation word in passing (e.g. control notes) — checked first so it
// wins over the include list below.
const EXCLUDE_TYPE_RE =
  /\bALARM\b|\bSTRUCTURE\b|\bBUILDING\b|\bHOUSE\b|\bVEHICLE\b|\bCAR\b|\bTRUCK\b|\bCHIMNEY\b/i;

// The RFS nature-of-call words fire weather is meaningful for.
const INCLUDE_TYPE_RE = /\bBUSH\b|\bGRASS\b|\bSCRUB\b|\bVEGETATION\b|\bSMOKE\b|\bUNKNOWN\s*FIRE\b/i;

export function isFireWeatherType(type: string): boolean {
  const t = (type ?? "").trim();
  if (!t) return false;
  if (EXCLUDE_TYPE_RE.test(t)) return false;
  return INCLUDE_TYPE_RE.test(t);
}

/** The stored snapshot attachFireWeather reads back to decide whether a job's
 *  figure is fresh enough to reuse. */
interface StoredFireWeather {
  primary_fbi: number;
  secondary_fbi: number;
  fbi_station: string;
  fbi_distance_km: number;
  fbi_observed_at: string;
  fbi_computed_at: string;
  fbi_observation: FireObservation;
}

function applyStored(group: IncidentRow[], prior: StoredFireWeather) {
  for (const row of group) {
    const r = row as IncidentRow & Record<string, unknown>;
    r.primary_fbi = prior.primary_fbi;
    r.secondary_fbi = prior.secondary_fbi;
    r.fbi_station = prior.fbi_station;
    r.fbi_distance_km = prior.fbi_distance_km;
    r.fbi_observed_at = prior.fbi_observed_at;
    r.fbi_computed_at = prior.fbi_computed_at;
    r.fbi_observation = prior.fbi_observation;
  }
}

function applyNull(group: IncidentRow[]) {
  for (const row of group) {
    const r = row as IncidentRow & Record<string, unknown>;
    r.primary_fbi = null;
    r.secondary_fbi = null;
    r.fbi_station = null;
    r.fbi_distance_km = null;
    r.fbi_observed_at = null;
    r.fbi_computed_at = null;
    r.fbi_observation = null;
  }
}

/**
 * Stamp every row with the nearest station's primary/secondary FBI, or null on
 * all fields when the row doesn't qualify at all (wrong type, or no coords —
 * this is what excludes FRNSW pages outright). Always sets every field so a
 * batch's rows keep uniform keys for the upsert — see feeder/poster.ts and
 * lib/store.ts.
 *
 * Rows are grouped by incident_no, not by row id: several rows can be
 * different brigades paged to the same job, and they must all show the same
 * figure. A group whose incident_no already has a figure computed within
 * THROTTLE_MS reuses it unchanged rather than recomputing — pass
 * `force: true` (scripts/backfill-fbi.ts) to skip that check for a deliberate
 * one-off recompute.
 *
 * Critically, a qualifying row that can't get a *fresh* figure right now (BOM
 * unreachable, no matching station, a failed stored-lookup) falls back to
 * whatever figure is already stored for its incident_no, however stale,
 * rather than being nulled — a job's FBI must never flicker to blank on a
 * re-page just because one particular ingest hit a transient hiccup. Only a
 * genuinely ineligible row, or one that has truly never had a figure, ends up
 * null.
 */
export async function attachFireWeather<T extends IncidentRow>(
  db: SupabaseClient,
  rows: T[],
  opts: { force?: boolean; joinInFlight?: boolean } = {},
): Promise<T[]> {
  const byIncident = new Map<string, T[]>();
  for (const row of rows) {
    const r = row as IncidentRow & Record<string, unknown>;
    if (r.coords == null || !isFireWeatherType(String(r.type ?? ""))) {
      // Genuinely doesn't qualify — re-typed away from fire, or never had
      // coords. This is the one case that's always null.
      applyNull([row]);
      continue;
    }
    const incNo = String(r.incident_no || r.id);
    if (!byIncident.has(incNo)) byIncident.set(incNo, []);
    byIncident.get(incNo)!.push(row);
  }
  if (byIncident.size === 0) return rows;

  // What's already on the board for these incident numbers — the throttle's
  // reuse source, and now also the fallback for a group whose fresh lookup
  // fails outright, so always fetched regardless of `force`.
  const stored = new Map<string, StoredFireWeather>();
  const incidentNos = [...byIncident.keys()];
  for (let i = 0; i < incidentNos.length; i += 200) {
    const { data, error } = await db
      .from("incidents")
      .select(
        `incident_no, primary_fbi, secondary_fbi, fbi_station, fbi_distance_km,
         fbi_observed_at, fbi_computed_at, fbi_observation`,
      )
      .in("incident_no", incidentNos.slice(i, i + 200))
      .not("fbi_computed_at", "is", null);
    if (error) {
      console.error("[fbi] stored lookup:", error.message);
      continue;
    }
    for (const row of (data ?? []) as (StoredFireWeather & { incident_no: string })[]) {
      const held = stored.get(row.incident_no);
      if (!held || row.fbi_computed_at > held.fbi_computed_at) stored.set(row.incident_no, row);
    }
  }

  const stations = await getStations(opts.joinInFlight);
  const now = Date.now();

  for (const [incNo, group] of byIncident) {
    const prior = stored.get(incNo);
    const withinThrottle =
      !opts.force && prior != null && now - new Date(prior.fbi_computed_at).getTime() < THROTTLE_MS;
    if (withinThrottle) {
      applyStored(group, prior!);
      continue;
    }

    // Every row in the group is the same job, so the same coordinates.
    const c = (group[0] as IncidentRow).coords as { lat: number; lng: number };
    let best: Station | null = null;
    let bestKm = Infinity;
    for (const s of stations) {
      const km = haversineKm(c, s);
      if (km < bestKm) {
        bestKm = km;
        best = s;
      }
    }

    if (best) {
      const computedAt = new Date().toISOString();
      const observedAt = new Date(best.observedAtEpoch * 1000).toISOString();
      const distanceKm = Math.round(bestKm * 10) / 10;
      for (const row of group) {
        const r = row as IncidentRow & Record<string, unknown>;
        r.primary_fbi = best.primaryFbi;
        r.secondary_fbi = best.secondaryFbi;
        r.fbi_station = best.name;
        r.fbi_distance_km = distanceKm;
        r.fbi_observed_at = observedAt;
        r.fbi_computed_at = computedAt;
        r.fbi_observation = best.observation;
      }
    } else if (prior) {
      // BOM unreachable, no stations, or (shouldn't happen) no match found —
      // keep showing the last good figure instead of erasing it.
      applyStored(group, prior);
    } else {
      // Never computed before and can't compute now.
      applyNull(group);
    }
  }

  return rows;
}

// ── Without holding up a callout ────────────────────────────────────────────

/** How long a page may wait for its fire weather before it goes out without. */
export const FIRE_WEATHER_WAIT_MS = 1_500;

const FBI_COLUMNS = [
  "primary_fbi", "secondary_fbi", "fbi_station", "fbi_distance_km",
  "fbi_observed_at", "fbi_computed_at", "fbi_observation",
] as const;

/** The row without any fbi_* keys: an upsert of it leaves those columns alone. */
function withoutFbi<T extends IncidentRow>(row: T): T {
  const copy: Record<string, unknown> = { ...row };
  for (const c of FBI_COLUMNS) delete copy[c];
  return copy as T;
}

/**
 * attachFireWeather for the live feed, where the row is a callout: whatever BOM
 * is doing, the rows come back within `waitMs`.
 *
 * In time, they carry their figures as usual. Otherwise they come back with no
 * fbi_* keys at all, and `finish(ids)`, called once they're stored, waits for the
 * lookup and fills in the figure. It never rejects, so it needn't be awaited.
 *
 * A row that qualifies but got no figure also comes back without the keys, never
 * as null: null would wipe one that another batch filled in since we looked.
 * Rows that don't qualify are still nulled, as attachFireWeather does. Because
 * the shapes differ, store the result with upsertIncidentRows().
 */
export async function attachFireWeatherWithin<T extends IncidentRow>(
  db: SupabaseClient,
  rows: T[],
  { waitMs = FIRE_WEATHER_WAIT_MS, attach = attachFireWeather as typeof attachFireWeather } = {},
): Promise<{ rows: T[]; finish: (storedIds: string[]) => Promise<void> }> {
  // Copies, because attachFireWeather writes on what it's given, and by the time
  // a late answer comes the originals are on their way to the database.
  const lookup = Promise.resolve()
    .then(() => attach(db, rows.map((r) => ({ ...r })), { joinInFlight: true }))
    .then((found) => found.map((r) => {
      const fields: Record<string, unknown> = r;
      const unknown = r.coords != null && isFireWeatherType(String(fields.type ?? "")) && fields.primary_fbi == null;
      return unknown ? withoutFbi(r) : r;
    }))
    .catch((err) => {
      console.error("[fbi] lookup:", err instanceof Error ? err.message : err);
      return rows.map(withoutFbi);
    });

  let timer: NodeJS.Timeout | undefined;
  const intime = await Promise.race([
    lookup,
    new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); }),
  ]);
  clearTimeout(timer);
  if (intime) return { rows: intime, finish: async () => {} };

  console.warn(`[fbi] no answer in ${waitMs}ms — storing ${rows.length} row(s) without it for now`);
  return {
    rows: rows.map(withoutFbi),
    finish: async (storedIds) => {
      try {
        await fillIn(db, await lookup, new Set(storedIds));
      } catch (err) {
        console.error("[fbi] late figure:", err instanceof Error ? err.message : err);
      }
    },
  };
}

/** Write late figures to stored rows, touching nothing but the fbi_* columns. */
async function fillIn(db: SupabaseClient, rows: IncidentRow[], stored: Set<string>): Promise<void> {
  // A job's rows share one figure, so rows of the same job and type share a write.
  const groups = new Map<string, IncidentRow[]>();
  for (const row of rows) {
    if (!stored.has(row.id) || row.primary_fbi == null) continue;
    const key = JSON.stringify([row.incident_no, row.type]);
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  for (const group of groups.values()) {
    const { error } = await db.from("incidents")
      .update(Object.fromEntries(FBI_COLUMNS.map((c) => [c, group[0][c]])))
      .in("id", group.map((r) => r.id))
      .is("primary_fbi", null)      // somebody else's figure stands
      .eq("type", group[0].type);   // re-typed since: that page did its own lookup
    if (error) console.error("[fbi] late figure:", error.message);
  }
}

/**
 * Upsert rows that may or may not carry fbi_* keys. One statement per shape:
 * PostgREST gives every row in a batch the same columns, so a row without the
 * keys, sent alongside one with them, would be written as null after all.
 */
export async function upsertIncidentRows(
  db: SupabaseClient, rows: IncidentRow[],
): Promise<{ data: Array<{ id: string; incident_no: string }>; error: { message: string } | null }> {
  const shapes = [rows.filter((r) => "primary_fbi" in r), rows.filter((r) => !("primary_fbi" in r))];
  const results = await Promise.all(shapes.filter((s) => s.length).map((s) =>
    db.from("incidents").upsert(s, { onConflict: "id" }).select("id, incident_no")));
  // What was stored is reported even if the other half failed: those rows are on
  // the board, and still have phones to ring.
  return {
    data: results.flatMap((r) => (r.data ?? []) as Array<{ id: string; incident_no: string }>),
    error: results.find((r) => r.error)?.error ?? null,
  };
}
