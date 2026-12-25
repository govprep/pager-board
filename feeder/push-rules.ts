import type { Incident } from "../lib/types";
import { alertKeysFor, wantsIncident, type AlertKeys, type AlertPrefs } from "../lib/alert-prefs";
import { fullerOf } from "../lib/incident-merge";

// The decisions behind an alert — who a job matches, whether it is still news,
// what the phone shows — with no database or network in them. Shared by the
// fan-out (push.ts) and by `npm run alerts check` (push-report.ts), so the
// explanation the script gives is the rule the feeder actually applied.

// Don't notify for pages that arrived long ago. Re-scraping history or seeding
// re-upserts old rows, and every one of them would ring as breaking news — the
// board has had March incidents buzzing phones in August.
const DEFAULT_MAX_AGE_MIN = 30;

export function maxAgeMin(): number {
  const raw = Number(process.env.PUSH_MAX_AGE_MIN);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_MAX_AGE_MIN;
}

export function isStale(inc: Incident, now = Date.now()): boolean {
  const received = Date.parse(inc.receivedAt);
  if (!Number.isFinite(received)) return false; // no usable time → treat as live
  return now - received > maxAgeMin() * 60_000;
}

/**
 * When a job's alert stops being worth delivering: 30 minutes from its newest
 * page. A page stamped in the future (a source with a wrong clock) counts from
 * now, so it can't buy itself a longer life. Widening PUSH_MAX_AGE_MIN widens
 * this too, or the pages it lets in would be born expired.
 */
export function incidentExpiry(pages: Incident[], now = Date.now()): string {
  const times = pages.map((p) => Date.parse(p.receivedAt)).filter(Number.isFinite);
  const newest = times.length ? Math.min(Math.max(...times), now) : now;
  return new Date(newest + Math.max(30, maxAgeMin()) * 60_000).toISOString();
}

/** Groups a job's pages into one notification (same key Slack threads on). */
export function groupKey(inc: { id: string; incidentNo: string }): string {
  return inc.incidentNo?.trim() || inc.id;
}

// FRNSW pages carry "FRINC"; everything else with a number we treat as RFS.
function isFrnsw(inc: Incident): boolean {
  return /\bFRINC\b/i.test(inc.raw);
}

/** A page with the keys it can be matched on, computed once per evaluation. */
export interface MatchablePage {
  inc: Incident;
  keys: AlertKeys;
}

export function matchable(inc: Incident): MatchablePage {
  return { inc, keys: alertKeysFor(inc.location, inc.raw) };
}

/**
 * The first page of the job this device asked for, or undefined if none.
 *
 * Page by page rather than on keys merged across the job: merging keeps a single
 * LGA, so if two pages disagree about the area, whoever watches the second one
 * would hear nothing. It also names the page that matters to this device — for a
 * station joining a job late, its own turnout rather than the first one's.
 */
export function matchingPage(prefs: AlertPrefs, pages: MatchablePage[]): Incident | undefined {
  return pages.find((p) => wantsIncident(prefs, p.keys))?.inc;
}

/** Minutes past midnight in Sydney, where every one of these phones is. */
export function sydneyMinutes(at: Date): number {
  const parts = new Intl.DateTimeFormat("en-AU", {
    timeZone: "Australia/Sydney", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** Start is included, end is not; start > end wraps midnight; equal means off. */
export function inQuietHours(
  start: number | null | undefined, end: number | null | undefined, at = new Date(),
): boolean {
  if (start == null || end == null || start === end) return false;
  const m = sydneyMinutes(at);
  return start < end ? m >= start && m < end : m >= start || m < end;
}

/**
 * The worst Fire Behaviour Index on the job, or null if it has none.
 *
 * The board shows the nearest station's two ratings side by side ("23 / 7") —
 * primary and secondary are two fuel types at the same station, not two places.
 * A notification has no room to explain that, and the pair invites the reader to
 * work out which half matters while they're pulling boots on, so this collapses
 * them to the single number that decides how the job is treated: the higher one.
 *
 * Read across every page, since one upserted before the figure existed would
 * otherwise decide the whole notification just by being first.
 */
function highestFbi(incs: Incident[]): number | null {
  let highest: number | null = null;
  for (const inc of incs) {
    for (const v of [inc.fireWeather?.primaryFbi, inc.fireWeather?.secondaryFbi]) {
      if (typeof v === "number" && Number.isFinite(v) && (highest == null || v > highest)) highest = v;
    }
  }
  return highest;
}

// Appended to the body rather than the title: the title is the one line a locked
// phone always shows in full, and the type (plus station, on FRNSW) already
// fills it. Only fire-weather jobs carry one at all, so this is silent on the
// AFA/MVA/structure traffic that is most of the board.
function withFbi(body: string, incs: Incident[]): string {
  const fbi = highestFbi(incs);
  if (fbi == null) return body;
  const note = `HIGHEST NEARBY FBI ${fbi}`;
  return body ? `${body} · ${note}` : note;
}

// Deep link to a specific incident card. The board reads ?incident= on load (or
// via a service-worker message when already open) and pops that card open.
function boardUrl(incidentNo: string): string {
  const base = process.env.BOARD_URL || "/";
  if (!incidentNo) return base;
  const sep = base.includes("?") ? "&" : "?";
  return `${base}${sep}incident=${encodeURIComponent(incidentNo)}`;
}

/** What the phone receives. */
export interface PushNote {
  title: string;
  body: string;
  url: string;
  tag: string;
}

/** `type` is the friendly, upper-cased name of `rep`'s type. */
export function newIncidentNote(type: string, rep: Incident, pages: Incident[]): PushNote {
  // The address comes from whichever page carries the fullest one; `rep` may be
  // a copy that was cut off at the suburb.
  const location = pages.reduce(fullerOf, rep).location;
  const frnsw = isFrnsw(rep);
  const name = type || "INCIDENT";
  return {
    title: frnsw && rep.unit ? `🚨 ${name} · ${rep.unit}` : `🚨 ${name}`,
    body: withFbi(location || (frnsw ? "" : rep.unit) || "", pages),
    url: boardUrl(rep.incidentNo?.trim() ?? ""),
    tag: groupKey(rep),
  };
}

export function unitsAddedNote(
  type: string, units: string[], rep: Incident, pages: Incident[],
): PushNote {
  const location = pages.reduce(fullerOf, rep).location;
  // The first place-name in the address ("RINGWOOD RD,WONGA PARK" → "RINGWOOD RD").
  const where = (location.split(",")[0] ?? "").trim() || location || "this incident";
  const verb = units.length > 1 ? "were added to" : "was added to";
  return {
    title: `🚒 ${type || "INCIDENT"}`,
    body: withFbi(`${units.join(", ")} ${verb} ${where}`, pages),
    url: boardUrl(rep.incidentNo?.trim() ?? ""),
    tag: groupKey(rep),
  };
}
