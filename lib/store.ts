import type { Incident, PagerMessage, RawStatus } from "./types";
import { parsePagerMessage, hasIncidentNumber } from "./parser";
import { parseStandDown, applyStandDowns, type StandDown } from "./standdown";
import { passesBoardFilter } from "./filter";
import { recordRawMessages } from "./raw-feed";
import { collapseById, dropWeakerThanStored, type IncidentRow } from "./incident-merge";
import { attachFireWeather } from "./fbi";
import { withInferredOrigin } from "./origin";
import { toIncident } from "./incident-row";
import { supabase } from "./supabase";
import { mergeById } from "./entries";
import { incidentFilter, keysetFilter } from "./query";
import { isBlockedIncident } from "./blocked-incidents";

// ---------------------------------------------------------------------------
// Supabase-backed store.  All functions are async.
// The `incidents` table schema is in supabase/schema.sql.
// ---------------------------------------------------------------------------

// Only the columns the board actually renders/searches — keeps the payload
// lean so large pages stay fast. (Drops `fields`, `slacked_at`, etc.)
const LIST_COLUMNS =
  "id, incident_no, type, unit, location, coords, received_at, raw, stopped_at, " +
  "primary_fbi, secondary_fbi, fbi_station, fbi_distance_km, fbi_observed_at, fbi_observation";

// The source record stays in pager_messages for auditability, but a
// decoder-corrupted page must not be visible if it predates the filter. Every
// read of the board starts here, so none can forget it; toVisible() then applies
// the full rule, which also catches a number stored with stray whitespace.
function boardRows() {
  return supabase.from("incidents").select(LIST_COLUMNS).neq("incident_no", "26-131793");
}

function toVisible(rows: unknown[] | null): Incident[] {
  return (rows ?? []).map(toIncident).filter((incident) => !isBlockedIncident(incident.incidentNo));
}

async function newestRows(limit: number, before?: string, beforeId?: string, search?: string) {
  let q = boardRows()
    .order("received_at", { ascending: false })
    .order("id", { ascending: false })
    .limit(limit);

  const filter = incidentFilter(search, before, beforeId);
  if (filter) q = q.or(filter);
  if (before && !beforeId) q = q.lt("received_at", before);

  const { data, error } = await q;
  if (error) throw new Error(error.message);
  return data ?? [];
}

/**
 * A page of incidents, newest first. Pass the `(before, beforeId)` of the
 * oldest row you already have to fetch the next older page (keyset pagination:
 * fast at any depth, and no duplicate/skipped rows even on tied timestamps).
 */
export async function listIncidents(
  limit = 200,
  before?: string,
  beforeId?: string,
): Promise<Incident[]> {
  return toVisible(await newestRows(limit, before, beforeId));
}

// The API answers with at most this many rows however many were asked for, and
// says nothing when it cuts a result short.
const API_ROW_CEILING = 1000;
// Incident numbers per sibling request: keeps the URL short, and at ~6 units to
// a job leaves a batch well inside one response.
const NUMBERS_PER_REQUEST = 100;
// No job has thousands of units. Past this something is wrong with the data, and
// failing is better than showing a job with units quietly missing.
const MAX_SIBLING_PAGES = 10;

/** Every row of the given incidents. Blank numbers are not incidents. */
async function rowsOfIncidents(numbers: string[]): Promise<Incident[]> {
  const wanted = [...new Set(numbers)].filter((no) => no.trim() && !isBlockedIncident(no));
  const batches: string[][] = [];
  for (let i = 0; i < wanted.length; i += NUMBERS_PER_REQUEST) {
    batches.push(wanted.slice(i, i + NUMBERS_PER_REQUEST));
  }
  const found = await Promise.all(batches.map(async (batch) => {
    const rows: unknown[] = [];
    for (let page = 0; page < MAX_SIBLING_PAGES; page++) {
      const from = page * API_ROW_CEILING;
      const { data, error } = await boardRows()
        .in("incident_no", batch)
        .order("id")
        .range(from, from + API_ROW_CEILING - 1);
      if (error) throw new Error(error.message);
      rows.push(...(data ?? []));
      if ((data ?? []).length < API_ROW_CEILING) return toVisible(rows);
    }
    throw new Error("Too many rows for one batch of incidents");
  }));
  return found.flat();
}

/** Every row of one job, newest first. Empty when there is no such job. */
export async function incidentRows(incidentNo: string): Promise<Incident[]> {
  return mergeById(await rowsOfIncidents([incidentNo.trim()]));
}

/**
 * Search the whole table, returning whole jobs. A row is one {incident, unit},
 * so the rows that match "STSUTTO" are only Sutton's: returning just those would
 * show each job as though nobody else had been sent to it.
 *
 * `limit` counts *matching rows*, newest first. Their siblings come on top, so
 * the response can be longer than `limit`, and `capped` says outright whether
 * older matches were left behind. Every job returned is complete, and none newer
 * than the cut is missing.
 */
export async function searchIncidents(
  search: string,
  limit = 500,
  before?: string,
  beforeId?: string,
): Promise<{ incidents: Incident[]; capped: boolean }> {
  // One more than asked for is what tells "exactly the limit" from "more".
  const rows = await newestRows(limit + 1, before, beforeId, search);
  const matches = toVisible(rows.slice(0, limit));
  const siblings = await rowsOfIncidents(matches.map((i) => i.incidentNo));
  return { incidents: mergeById(matches, siblings), capped: rows.length > limit };
}

export async function getIncident(id: string): Promise<Incident | undefined> {
  const { data, error } = await supabase
    .from("incidents")
    .select("*")
    .eq("id", id)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return undefined;
  return toIncident(data);
}

/**
 * Ingest one or more raw pager lines. Returns the parsed incidents that were
 * upserted. Duplicate incident IDs are updated in place.
 */
export async function addRawMessages(input: string | string[]): Promise<Incident[]> {
  let lines = Array.isArray(input) ? input : [input];

  // The POST endpoint is a source like any other: record the unfiltered stream
  // into the raw feed before the board filter runs.
  await recordRawMessages(supabase, lines.map((raw) => ({ raw })), "api");

  // Board filter — matches feeder/poster.ts so a line POSTed here is treated
  // exactly as it would be arriving from a live source.
  lines = lines.filter(passesBoardFilter);
  if (lines.length === 0) return [];

  // Stand-down notices (STOP/STAND DOWN/NNTA) cancel resources on an existing
  // incident rather than being stored as a page of their own — pull them out
  // first so they never reach the parser (which would otherwise read "STOP" as
  // a real TYPE/location update and clobber the incident it refers to on
  // upsert).
  const standDowns = new Map<string, StandDown>();
  const normalLines: string[] = [];
  for (const line of lines) {
    const sd = parseStandDown(line);
    if (sd) standDowns.set(line.replace(/\s+/g, " ").trim(), sd);
    else normalLines.push(line);
  }
  await applyStandDowns(supabase, [...standDowns.values()], "api");

  const parsed: Incident[] = [];
  for (const line of normalLines) {
    const inc = parsePagerMessage(line);
    // Only numbered incidents (RFS + FRNSW) are stored — SES and any
    // number-less pages are dropped.
    if (inc && hasIncidentNumber(inc)) parsed.push(inc);
  }
  if (parsed.length === 0) return [];

  // Same floor the feeder applies (lib/incident-merge.ts): a POSTed line is a
  // source like any other, so a thin copy of a page mustn't overwrite a fuller
  // one already on the board. Lines POSTed here carry no timestamp of their own,
  // so within a batch the fullest copy simply wins.
  const rows = collapseById(
    parsed.map((inc) => ({
      hasTime: false,
      row: {
        id: inc.id,
        incident_no: inc.incidentNo,
        type: inc.type,
        unit: inc.unit,
        location: inc.location,
        coords: inc.coords,
        fields: inc.fields,
        received_at: inc.receivedAt,
        raw: inc.raw,
      } satisfies IncidentRow,
    })),
  ).map(({ row }) => row);

  // Nearest station's Fire Behaviour Index, for the RFS calls it applies to.
  const withFireWeather = await attachFireWeather(supabase, rows);

  const kept = await dropWeakerThanStored(supabase, withFireWeather, "api");
  if (kept.length === 0) return [];

  const { data, error } = await supabase
    .from("incidents")
    .upsert(kept, { onConflict: "id" })
    .select();
  if (error) throw new Error(error.message);
  return (data ?? []).map(toIncident);
}

// ---------------------------------------------------------------------------
// Raw pager feed (`pager_messages`) — the unfiltered stream behind the board.
// Written by lib/raw-feed.ts:recordRawMessages(); read here for /api/raw.
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function toPagerMessage(row: any): PagerMessage {
  // Rows backfilled from `incidents` carry no origin (it was never stored), so
  // recover what the line itself gives away. Stored values always win.
  const { agency, origin } = withInferredOrigin(row.raw ?? "", {
    agency: row.agency ?? null,
    origin: row.origin ?? null,
  });

  return {
    hash: row.hash,
    raw: row.raw,
    status: (row.status ?? "dropped") as RawStatus,
    incidentNo: row.incident_no ?? null,
    capcode: row.capcode ?? null,
    agency,
    origin,
    // "backfill" is a bookkeeping marker for rows reconstructed from the board,
    // not somewhere a page actually came from — don't surface it as a source.
    sources: (row.sources ?? []).filter((s: string) => s !== "backfill"),
    receivedAt: row.received_at,
    lastSeenAt: row.last_seen_at ?? row.received_at,
    seenCount: row.seen_count ?? 1,
  };
}

export interface RawFeedQuery {
  limit?: number;
  /** Keyset cursor: the (receivedAt, hash) of the oldest row you already have. */
  before?: string;
  beforeHash?: string;
  /** Free-text match against the line itself. */
  q?: string;
  /** Restrict to one classification. */
  status?: RawStatus;
  /** Every line the pipeline tied to this incident number. */
  incidentNo?: string;
}

/**
 * A page of the raw feed, newest first. Same keyset scheme as listIncidents —
 * fast at any depth, no duplicates or skips on tied timestamps.
 *
 * Search runs server-side because this
 * table holds everything, so a useful search has to reach past the loaded page.
 */
export async function listPagerMessages({
  limit = 200,
  before,
  beforeHash,
  q,
  status,
  incidentNo,
}: RawFeedQuery = {}): Promise<PagerMessage[]> {
  let query = supabase
    .from("pager_messages")
    // `*` rather than a column list so this query keeps working against a
    // database that hasn't had the latest schema.sql applied yet — a missing
    // capcode/agency/origin column just reads as absent, and lib/origin.ts
    // fills what it can. Naming them would 500 the whole page instead. Every
    // column here is small except `raw`, which we need regardless.
    .select("*")
    .order("received_at", { ascending: false })
    .order("hash", { ascending: false })
    .limit(limit);

  if (status) query = query.eq("status", status);

  // The whole history of one job: initial page, every re-page to another
  // brigade, and the stand-down. Classification stamps `incident_no` on any
  // line it could read a number out of, whichever bucket it landed in, so this
  // catches dropped lines too.
  if (incidentNo) query = query.eq("incident_no", incidentNo);

  if (q) {
    // Drop the characters PostgREST uses to separate filter values, then escape
    // LIKE's wildcards, so a search for "%" matches a literal % instead of
    // everything and can't reshape the filter.
    const safe = q.replace(/[\\,()]/g, " ").replace(/[%_]/g, "\\$&");
    query = query.ilike("raw", `%${safe}%`);
  }

  if (before) {
    query = beforeHash
      ? query.or(keysetFilter(before, "hash", beforeHash))
      : query.lt("received_at", before);
  }

  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return (data ?? []).map(toPagerMessage);
}

/** Wipe all incidents. */
export async function clearStore(): Promise<void> {
  const { error } = await supabase
    .from("incidents")
    .delete()
    .neq("id", "");
  if (error) throw new Error(error.message);
}
