import type { SupabaseClient } from "@supabase/supabase-js";
import { createServerClient } from "../lib/supabase-server";
import { parsePagerMessage, hasIncidentNumber, pageTime } from "../lib/parser";
import { parseStandDown, mergeStandDown, applyStandDowns, type StandDown } from "../lib/standdown";
import { passesBoardFilter } from "../lib/filter";
import { recordRawMessages } from "../lib/raw-feed";
import { collapseById, dropWeakerThanStored, type IncidentRow } from "../lib/incident-merge";
import { attachFireWeatherWithin, upsertIncidentRows } from "../lib/fbi";
import { makeMutex } from "../lib/mutex";
import type { Incident } from "../lib/types";
import { postPending } from "./slack";
import { pushPending, startPushDelivery, stopPushDelivery } from "./push";

export interface PagerLine {
  raw: string;
  receivedAt?: string; // ISO string — defaults to now() if omitted
  /**
   * Where the page came from, when the source tells us. rfspager.app has
   * Capcode/Agency/Brigade columns and PagerMon returns address/agency/alias —
   * the same three fields under different names. Shown on /raw; for rows that
   * lack them, lib/origin.ts recovers what it can from the line's own text.
   */
  capcode?: string | null;
  agency?: string | null;
  origin?: string | null;
  /**
   * False when the source already knows this line can't become a board row —
   * currently only an rfspager row with no parseable time, which would scramble
   * the board's ordering. Such lines are still recorded in the raw feed.
   * Defaults to true.
   */
  boardEligible?: boolean;
}

export type PostFn = (lines: PagerLine[], source: string) => Promise<void>;

export interface Writer {
  post: PostFn;
  clear: () => Promise<void>;
  /** For shutdown: finish the writes and sends under way, and start no more sends. */
  close: () => Promise<void>;
}

// Pages the database wouldn't take are kept and tried again: the sources have
// already moved past them and none will offer them twice.
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const RETRY_FOR_MS = 2 * 60 * 60_000;
/** Lines, across all batches. Days of traffic, and still only a few MB. */
const RETRY_LINES = 5_000;

/**
 * The write path shared by every source. Also starts background push delivery
 * (a no-op without VAPID keys); a short-lived script that only wants to write
 * rows can pass `deliverPushes: false`.
 */
export function makeWriter({ deliverPushes = true } = {}): Writer {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";

  if (!url || !key) {
    throw new Error(
      "NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set",
    );
  }

  const db: SupabaseClient = createServerClient(url, key);
  if (deliverPushes) startPushDelivery(db);

  // All sources share one writer, so this serialises the compare-then-upsert
  // across every one of them. See lib/mutex.ts for why that matters.
  const serialize = makeMutex();

  // Slack runs behind its own lock: two batches of one job posting at once would
  // each find no thread and open one.
  const slackInTurn = makeMutex();

  const writing = new Set<Promise<void>>();
  let held = 0; // lines waiting to be written again

  function writeAgain(lines: PagerLine[], source: string, heardAt: number, tries: number) {
    if (Date.now() - heardAt > RETRY_FOR_MS || held + lines.length > RETRY_LINES) {
      console.error(`[${source}] giving up on ${lines.length} line(s) the database wouldn't take`);
      return;
    }
    held += lines.length;
    const wait = Math.min(RETRY_MIN_MS * 2 ** tries, RETRY_MAX_MS);
    console.warn(`[${source}] ${lines.length} line(s) not stored; trying again in ${wait / 1000}s`);
    setTimeout(() => {
      held -= lines.length;
      void track(writeBoard(lines, source, heardAt, tries + 1))
        .catch((err) => console.error(`[${source}]`, err instanceof Error ? err.message : err));
    }, wait).unref();
  }

  function track(work: Promise<void>): Promise<void> {
    writing.add(work);
    const done = () => { writing.delete(work); };
    work.then(done, done);
    return work;
  }

  // Wipes the board only. `pager_messages` is an append-only record of what came
  // over the air, so a board reset deliberately leaves it intact.
  async function clear() {
    const { error } = await db.from("incidents").delete().neq("id", "");
    if (error) throw new Error(error.message);
    // Drop thread mappings too, so a re-ingest starts fresh parent messages
    // instead of replying into now-orphaned Slack threads.
    const { error: threadError } = await db.from("incident_threads").delete().neq("incident_no", "");
    if (threadError) throw new Error(threadError.message);
  }

  async function write(lines: PagerLine[], source: string) {
    if (!lines.length) return;

    // Record the unfiltered stream — /raw shows everything that came over the
    // air, including the lines the board deliberately throws away. Sources hand
    // us their traffic unfiltered; the board filter runs below.
    //
    // Started here but NOT awaited until the board row is written. `incidents`
    // and `pager_messages` share no keys and nothing below reads the raw feed
    // back, so the ordering was never load-bearing — but every Supabase round
    // trip from this host costs ~200ms, and awaiting this one first put the raw
    // feed's write in front of the board's on every single page. Measured
    // end-to-end, the fastest source (pager-feed) delivers in ~1.0s, of which
    // roughly four sequential round trips are ours; this is one of them.
    //
    // It stays best-effort either way: the raw feed is an observability
    // surface, so a failure here is logged, not thrown.
    const rawWrite = recordRawMessages(db, lines, source).catch((err) =>
      console.error(`[${source}] raw feed:`, err instanceof Error ? err.message : err),
    );

    // The board path runs alongside it; the raw write is still settled before
    // we return, so a batch never leaves a write dangling behind it.
    try {
      await track(writeBoard(lines, source));
    } finally {
      await rawWrite;
    }
  }

  async function writeBoard(lines: PagerLine[], source: string, heardAt = Date.now(), tries = 0) {
    // Board filter. Until now this lived in each source; it sits here so the
    // raw feed above sees the traffic the board rejects. A line earns a look
    // from the parser only if it's structurally sound or is a stand-down.
    lines = lines.filter((l) => l.boardEligible !== false && passesBoardFilter(l.raw));
    if (!lines.length) return;

    // Stand-down notices (STOP/STAND DOWN/NNTA) cancel resources on an existing
    // incident rather than being parsed as a page of their own — pull them out
    // first so they never reach parsePagerMessage (which would otherwise read
    // "STOP" as a real TYPE/location update and clobber the incident it refers
    // to on upsert). Deduplicated by line, since the same notice reaches several
    // sources; two notices naming different brigades are both kept.
    //
    // Copies that collapse together are merged rather than overwritten: the
    // brigade a notice was paged to is what attributes an otherwise unnamed
    // stand-down, and each copy carries its own (see lib/standdown.ts).
    const standDowns = new Map<string, StandDown>();
    const normalLines: PagerLine[] = [];
    for (const line of lines) {
      const sd = parseStandDown(line.raw, line.origin);
      if (!sd) { normalLines.push(line); continue; }
      const key = line.raw.replace(/\s+/g, " ").trim();
      const seen = standDowns.get(key);
      standDowns.set(key, seen ? mergeStandDown(seen, sd) : sd);
    }
    await applyStandDowns(db, [...standDowns.values()], source);

    lines = normalLines;
    if (!lines.length) return;

    // Track whether each line carried an explicit time — from the source, or
    // from a logging prefix on the line itself. parsePagerMessage fills a now()
    // default when it had neither, so we can't tell from received_at alone.
    const parsed = lines
      .map(({ raw, receivedAt }) => {
        const hasTime = receivedAt != null || pageTime(raw) != null;
        // A page on its second try was heard when it was heard, not now.
        const inc = parsePagerMessage(raw, hasTime ? receivedAt : new Date(heardAt).toISOString());
        return inc ? { inc, hasTime } : null;
      })
      // Only numbered incidents (RFS + FRNSW) are stored/mirrored — SES and
      // number-less pages are dropped at ingestion.
      .filter((p): p is { inc: Incident; hasTime: boolean } =>
        p !== null && hasIncidentNumber(p.inc));

    if (!parsed.length) return;

    // Collapse duplicate ids within the batch, keeping the fullest copy — a
    // batch can carry both a complete page and a truncated decode of it.
    const unique = collapseById(
      parsed.map(({ inc, hasTime }) => ({
        hasTime,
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
    // BOM gets a moment to answer; after that the callout goes without it and
    // `finish` fills the figure in on the stored rows when it comes.
    const { rows: withFireWeather, finish } = await attachFireWeatherWithin(db, unique);

    // Then the same comparison against what's already on the board, so a thinner
    // copy of a page can't overwrite a fuller one that landed earlier. Held
    // together with the upsert so a concurrent source can't slip between them.
    const { data, error } = await serialize(async () => {
      const kept = await dropWeakerThanStored(db, withFireWeather, source);
      if (!kept.length) return { data: null, error: null };
      return upsertIncidentRows(db, kept);
    });

    // Not a return: some rows may have been stored, and those still alert.
    if (error) {
      console.error(`[${source}] supabase:`, error.message);
      writeAgain(lines, source, heardAt, tries);
    }

    const count = data?.length ?? 0;
    if (count) console.log(`[${source}] +${count} incident(s)`);

    // Ring the phones (no-op unless VAPID keys are set) and mirror to Slack
    // (no-op unless SLACK_BOT_TOKEN is set). Neither waits for the other, and
    // the source's next page waits for neither: both go out over somebody
    // else's servers, which must not decide how fast a callout reaches us.
    //
    // Every upserted row goes to push, including ones it has seen before — a
    // fuller copy of a stored page is exactly when a new area can match. A
    // failure keeps the page queued, so there is no error to handle here.
    if (count) {
      void finish(data!.map((r) => r.id));
      void pushPending(db, data!);
      void slackInTurn(() => postPending(db, data!.map((r) => r.id)))
        .catch((err) => console.error("[slack]", err instanceof Error ? err.message : err));
    }
  }

  async function close() {
    // Together: a page still being written leaves its alerts in the ledger, and the
    // next process sends them as soon as it starts.
    await Promise.allSettled([...writing, stopPushDelivery(db)]);
  }

  return { post: write, clear, close };
}
