import type { Incident } from "@/lib/types";
import { alertKeysFor, wantsIncident, type AlertPrefs } from "@/lib/alert-prefs";
import { jobKey, type Entry } from "@/lib/entries";

// Which of the board's jobs are on show: the "My areas" view and the filters.
//
// The rule throughout: a job is hidden only when we know it should be, and what
// is hidden is counted and said. This is a board people respond from.

export type BoardView = "all" | "mine";
export type Agency = "any" | "frnsw" | "other";
export type BoardFilters = { agency: Agency; hideStoodDown: boolean };

export const NO_FILTERS: BoardFilters = { agency: "any", hideStoodDown: false };

/** How far back a hidden job is still worth mentioning unprompted. */
export const RECENT_MS = 60 * 60_000;

/** Has this device narrowed its alerts to somewhere? "Everything" is no area. */
export function hasAreas(prefs: AlertPrefs | null): prefs is AlertPrefs {
  return !!prefs && !prefs.alertAll && prefs.lgas.length + prefs.stations.length > 0;
}

/**
 * Would this job have alerted this device? Page by page, as the feeder decides it
 * (matchingPage in feeder/push-rules.ts): merging a job's pages first would keep
 * only one of two areas its pages disagree about.
 */
export function inMyAreas(prefs: AlertPrefs, rows: Incident[]): boolean {
  return rows.some((row) => wantsIncident(prefs, alertKeysFor(row.location, row.raw)));
}

/** FRNSW says so on every page it sends. The rest is RFS, with some VRA rescue. */
export function isFrnsw(rows: Incident[]): boolean {
  return rows.some((row) => /\bFRINC\b/i.test(row.raw));
}

/**
 * Every resource sent has been stood down. The nearest thing to "closed" that the
 * pager carries: most jobs end without a word, so there is no "active" to offer.
 */
export function isStoodDown(entry: Entry): boolean {
  return entry.units.length > 0 && entry.units.every((unit) => unit.stopped);
}

export function rowsByJob(rows: Incident[]): Map<string, Incident[]> {
  const byJob = new Map<string, Incident[]>();
  for (const row of rows) {
    const held = byJob.get(jobKey(row));
    if (held) held.push(row);
    else byJob.set(jobKey(row), [row]);
  }
  return byJob;
}

export type Selection = {
  shown: Entry[];
  /** Hidden by "My areas". */
  outside: Entry[];
  /** In view, but hidden by a filter. */
  filtered: Entry[];
};

/** `areas` null shows every area: the "All" view, or areas we don't know (yet). */
export function selectJobs(
  jobs: Entry[],
  rows: Map<string, Incident[]>,
  areas: AlertPrefs | null,
  filters: BoardFilters,
): Selection {
  const out: Selection = { shown: [], outside: [], filtered: [] };
  for (const job of jobs) {
    const pages = rows.get(job.key) ?? [job.inc];
    if (areas && !inMyAreas(areas, pages)) out.outside.push(job);
    else if (
      (filters.agency !== "any" && isFrnsw(pages) !== (filters.agency === "frnsw")) ||
      (filters.hideStoodDown && isStoodDown(job))
    ) out.filtered.push(job);
    else out.shown.push(job);
  }
  return out;
}

export function startedSince(jobs: Entry[], cutoff: number): number {
  return jobs.filter((job) => Date.parse(job.inc.receivedAt) >= cutoff).length;
}

/** The filters that are on, in words. */
export function filterNames({ agency, hideStoodDown }: BoardFilters): string[] {
  return [
    ...(agency === "frnsw" ? ["FRNSW only"] : agency === "other" ? ["RFS and others only"] : []),
    ...(hideStoodDown ? ["stood-down jobs hidden"] : []),
  ];
}

const jobs = (n: number) => `${n} ${n === 1 ? "job" : "jobs"}`;

/**
 * What the view is leaving out. While searching that is every match, since someone
 * is looking for one; otherwise only what is recent enough to be news.
 */
export function hiddenNote(selection: Selection, searching: boolean, now: number): string {
  const count = (list: Entry[]) => (searching ? list.length : startedSince(list, now - RECENT_MS));
  const outside = count(selection.outside);
  const filtered = count(selection.filtered);
  const parts = [
    ...(outside ? [`${outside} more outside your areas`] : []),
    ...(filtered ? [`${filtered} more hidden by filters`] : []),
  ];
  if (!parts.length) return "";
  return `${parts.join(", ")}${searching ? "" : " in the last hour"}`;
}

/** Why there is nothing to show. `since` is how far back the loaded jobs reach. */
export function emptyReason(o: {
  search: string;
  areas: boolean;
  filters: BoardFilters;
  selection: Selection;
  since: string;
}): string {
  const { outside, filtered } = o.selection;
  if (outside.length + filtered.length === 0) return o.search ? `No results for “${o.search}”` : "No incidents.";
  const what = o.search ? `Nothing matching “${o.search}”` : "No jobs";
  const where = [...(o.areas ? ["in your areas"] : []), ...(filterNames(o.filters).length ? ["with these filters"] : [])].join(" ");
  const reach = o.since && !o.search ? ` since ${o.since}` : "";
  return `${what} ${where}${reach}. ${jobs(outside.length + filtered.length)} hidden.`;
}

/** What a screen reader is told about jobs that have just been paged. */
export function arrivalMessage(arrived: Entry[]): string {
  if (arrived.length === 0) return "";
  if (arrived.length > 1) return `${arrived.length} new jobs. Latest: ${describe(arrived[0])}`;
  return `New job: ${describe(arrived[0])}`;
}

function describe({ inc, units }: Entry): string {
  const place = inc.location.split(",").slice(0, 2).map((part) => part.trim()).filter(Boolean).join(", ");
  return [inc.type || "type not given", place || units.map((u) => u.name).slice(0, 3).join(", ")].filter(Boolean).join(", ");
}
