import type { Incident } from "@/lib/types";
import { mergeById } from "@/lib/entries";

// How rows pushed over Realtime meet rows that were fetched.
//
// The board holds three lists: the loaded pages, the results of a whole-table
// search, and the rows of the open card. All of them have to hear about a live
// change, and each may have a request in flight that was answered before it.

export type LiveEvent = { kind: "upsert"; row: Incident } | { kind: "delete"; id: string };

/**
 * The recent live events, so a response can be brought up to date with whatever
 * arrived while it was in flight: note `revision` before asking, then apply
 * `since(revision)` to the answer. Without that an older HTTP snapshot would
 * quietly undo a newer live update.
 */
export class LiveLog {
  revision = 0;
  private events: LiveEvent[] = [];

  record(event: LiveEvent): void {
    this.revision += 1;
    this.events.push(event);
    // Requests last seconds; this is hours of traffic.
    if (this.events.length > 4000) this.events = this.events.slice(-2000);
  }

  since(revision: number): LiveEvent[] {
    const count = this.revision - revision;
    return count > 0 ? this.events.slice(-count) : [];
  }
}

/**
 * Apply live events to a list. A row already in it is always replaced; a new one
 * joins only if `wants` it. Returns the same array when nothing applied, so state
 * holding it doesn't re-render for unrelated traffic.
 */
export function applyEvents(
  rows: Incident[],
  events: LiveEvent[],
  wants: (inc: Incident) => boolean,
): Incident[] {
  let next = rows;
  for (const event of events) {
    if (event.kind === "delete") {
      if (next.some((i) => i.id === event.id)) next = next.filter((i) => i.id !== event.id);
    } else if (next.some((i) => i.id === event.row.id) || wants(event.row)) {
      next = mergeById(next, [event.row]);
    }
  }
  return next;
}

/**
 * Fold a live row into the loaded pages.
 *
 * The one row not to apply is one older than everything currently loaded and
 * not already held: the board holds the newest page and fetches older ones on
 * scroll, so dropping such a row in would seat it directly under the oldest
 * row on screen as though nothing lay between them. That's a backfill
 * re-upserting history rather than a job being paged; the scroll fetch will
 * find it in its proper place.
 */
export function admitLiveRow(rows: Incident[], inc: Incident, hasMore: boolean): Incident[] {
  const oldest = rows[rows.length - 1];
  const known = rows.some((p) => p.id === inc.id);
  if (!known && hasMore && oldest &&
      (inc.receivedAt < oldest.receivedAt || (inc.receivedAt === oldest.receivedAt && inc.id < oldest.id))) {
    return rows;
  }
  return mergeById(rows, [inc]);
}

/** Live events folded into the loaded pages; `hasMore` as in admitLiveRow. */
export function foldLive(rows: Incident[], events: LiveEvent[], hasMore: boolean): Incident[] {
  return events.reduce((held, event) => event.kind === "upsert"
    ? admitLiveRow(held, event.row, hasMore)
    : applyEvents(held, [event], () => false), rows);
}

const newerThan = (a: Incident, b: Incident) =>
  a.receivedAt > b.receivedAt || (a.receivedAt === b.receivedAt && a.id > b.id);

/**
 * Put a freshly read run of the newest rows (newest first) together with what is
 * held. The read is the whole truth from its oldest row up, so a held row in that
 * range that it lacks was deleted while nobody was listening. Below it, held rows
 * stay.
 *
 * Unless the two don't meet. After a long suspend there can be more new rows than
 * one page holds, and nothing would ever fetch the ones in between, so the page
 * then replaces the list and paging starts again from it (`reset`).
 *
 * `top` is the newest row of the last read folded in: everything from it down to
 * the oldest held row is known to be there. Live rows can't stand in for it, as
 * on waking they arrive at the top of the list with the gap still beneath them.
 * Null before the first read.
 */
export function foldPage(
  held: Incident[],
  page: Incident[],
  { whole, top }: { whole: boolean; top: Incident | null },
): { rows: Incident[]; reset: boolean } {
  const oldest = page[page.length - 1];
  if (whole || !oldest) return { rows: page, reset: true };
  if (!top || newerThan(oldest, top)) return { rows: page, reset: true };
  return { rows: mergeById(held.filter((i) => newerThan(oldest, i)), page), reset: false };
}

/**
 * Freshen rows already held from a newer response, adding none. Search results
 * and a re-read card can be fresher than a page loaded an hour ago, but the rest
 * of what they carry is history, and must not reach the board as if just paged.
 */
export function patchKnown(rows: Incident[], fresh: Incident[]): Incident[] {
  const byId = new Map(fresh.map((i) => [i.id, i]));
  return rows.some((i) => byId.has(i.id)) ? rows.map((i) => byId.get(i.id) ?? i) : rows;
}
