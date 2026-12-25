import type { Coords, Incident } from "./types";
import { hasIncidentNumber } from "./parser";
import { mergeEntries, splitAddress, type Entry } from "./entries";
import { placeJob } from "./incident-points";
import { lgaFromLocation, lgaKey } from "./lga";
import type { Placed } from "./map-features";

// The live map's decisions, apart from React: which jobs are in the window,
// where they go, and what changed since the last pass.

// A job has to have started this recently to count as news rather than as
// history arriving. Same reasoning, and the same number, as the board's flash.
export const NEW_JOB_MAX_AGE_MS = 10 * 60_000;

// One flashing badge, keyed by the job and the resource together. A job key
// never contains a space (it's an incident number), so it can't collide with a
// resource name that does ("428 QUEANBEYAN").
export function unitFlashKey(jobKey: string, unit: string): string {
  return `${jobKey} ${unit}`;
}

// Rows older than this are let go of. Twice the widest window, so a job that
// began before the window opened still has the row that says when it began.
const HOLD_MS = 48 * 3_600_000;

/** Drop rows no window can show, so a map left open for weeks doesn't keep them all. */
export function dropOldRows(incidents: Incident[], now: number): Incident[] {
  const cutoff = now - HOLD_MS;
  return incidents.filter((i) => new Date(i.receivedAt).getTime() >= cutoff);
}

// Jobs that *started* inside the window. Merged first and filtered after, so a
// job keeps the fullest copy of its address and its real start time rather
// than whichever of its rows happened to fall inside the cutoff.
export function entriesInWindow(incidents: Incident[], hours: number, now: number): Entry[] {
  const cutoff = now - hours * 3_600_000;
  return mergeEntries(incidents.filter(hasIncidentNumber))
    .filter((e) => new Date(e.inc.receivedAt).getTime() >= cutoff)
    .sort((a, b) =>
      a.inc.receivedAt < b.inc.receivedAt ? 1 : a.inc.receivedAt > b.inc.receivedAt ? -1 : 0,
    );
}

type Lookup = (query: string) => Coords | null | undefined;

function placementOf(entry: Entry) {
  return placeJob({
    coords: entry.inc.coords,
    location: entry.inc.location,
    units: entry.units.map((u) => u.name),
    raw: entry.inc.raw,
  });
}

/** Every job that can be put somewhere, with how well we know where. */
export function placeEntries(entries: Entry[], lookup: Lookup): Placed[] {
  const out: Placed[] = [];
  for (const entry of entries) {
    const where = placementOf(entry);
    if (where.precision === "exact") {
      out.push({ entry, coords: where.coords, precision: "exact", place: entry.inc.location });
      continue;
    }
    if (where.precision === "none") continue;
    const found = lookup(where.query);
    if (found) out.push({ entry, coords: found, precision: where.precision, place: where.label });
  }
  return out;
}

/** The places still to be looked up, as query → Mapbox place types, once each. */
export function pendingLookups(entries: Entry[], lookup: Lookup): Map<string, string> {
  const pending = new Map<string, string>();
  for (const entry of entries) {
    const where = placementOf(entry);
    if (where.precision === "exact" || where.precision === "none") continue;
    if (lookup(where.query)) continue;
    pending.set(where.query, where.types);
  }
  return pending;
}

/** Each job's resources by name — the baseline the next pass is compared with. */
export function unitsByJob(entries: Entry[]): Map<string, Set<string>> {
  return new Map(entries.map((e) => [e.key, new Set(e.units.map((u) => u.name))]));
}

// A resource added to a job already on the map. Not a job we've only just
// seen — every resource on that is new, and the job itself is the news.
// Marked per {job, resource}, the same key the board uses, and flashed the
// same blue on the card's badge (globals.css, `.badge.added`).
export function joinedUnitKeys(entries: Entry[], before: Map<string, Set<string>>): string[] {
  const joined: string[] = [];
  for (const e of entries) {
    const had = before.get(e.key);
    if (!had) continue;
    for (const u of e.units) if (!had.has(u.name)) joined.push(unitFlashKey(e.key, u.name));
  }
  return joined;
}

/** Jobs the last pass didn't hold that were paged recently enough to be news. */
export function arrivedJobs(entries: Entry[], before: Map<string, Set<string>>, now: number): Entry[] {
  const cutoff = now - NEW_JOB_MAX_AGE_MS;
  return entries.filter(
    (e) => !before.has(e.key) && new Date(e.inc.receivedAt).getTime() >= cutoff,
  );
}

export type Toast = { key: string; label: string; place: string; at: number };

export function toastFor(e: Entry, at: number): Toast {
  return {
    key: e.key,
    label: e.inc.type ? e.inc.type.toUpperCase() : `INCIDENT ${e.inc.incidentNo}`,
    place: e.inc.location
      ? splitAddress(e.inc.location).locality || e.inc.location
      : e.units[0]?.name ?? "",
    at,
  };
}

// The usual case is nothing flashing; one shared empty set keeps that from
// handing the card a new object on every render.
const EMPTY_SET: ReadonlySet<string> = new Set<string>();

// The flashing badges belong to one job, so the card is handed bare resource
// names rather than the whole {job, resource} set.
export function joinedForJob(joinedUnits: ReadonlySet<string>, jobKey: string | null): ReadonlySet<string> {
  if (!jobKey || joinedUnits.size === 0) return EMPTY_SET;
  const prefix = `${jobKey} `;
  return new Set(
    [...joinedUnits].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)),
  );
}

// The alert-preferences picker offers the areas the loaded traffic mentions,
// exactly as the board builds them.
export function lgaCounts(incidents: Incident[]): { name: string; count: number }[] {
  const counts = new Map<string, { name: string; seen: Set<string> }>();
  for (const i of incidents) {
    const name = lgaFromLocation(i.location);
    if (!name) continue;
    const key = lgaKey(name);
    if (!counts.has(key)) counts.set(key, { name, seen: new Set() });
    counts.get(key)!.seen.add(i.incidentNo || i.id);
  }
  return [...counts.values()]
    .map(({ name, seen }) => ({ name, count: seen.size }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
