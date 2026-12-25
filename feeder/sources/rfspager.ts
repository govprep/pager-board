import type { PostFn, PagerLine } from "../poster";
import { passesBoardFilter } from "../../lib/filter";
import { cleanError, newestPage, recordError, recordMessage, recordOk } from "../health";

// rfspager.app through its public API (https://rfspager.app/docs): no key, and
// it asks to be read from the live stream rather than by polling. It used to be
// scraped from the page's table, which a redesign in December 2026 took away.
//
// The stream has no ids and replays nothing, so the message feed fills in what
// was missed: at startup, and after every reconnect. That is often: the docs
// promise a comment every 30 s to keep the connection open, but what their server
// does (December 2026) is send none and close it at 30 s exactly. So a stream
// ending after a while is routine, and only one that won't start is a fault.

const API = "https://rfspager.app/api/public";
const HEADERS = { "User-Agent": "pager-client/1.0" };
const PER_PAGE = 100;
/** Plenty for the second between two connections, which is nearly every read. */
const FIRST_PAGE = 25;
/** About four hours of messages. A longer outage isn't news any more. */
const MAX_PAGES = 5;
const FEED_TIMEOUT_MS = 20_000;
/** Longer than their keepalive, should it ever come. */
const IDLE_MS = 75_000;
const RETRY_MIN_MS = 5_000;
export const RETRY_MAX_MS = 90_000;
/** A stream that lasted this long ended as they all do: go straight back. */
export const ROUTINE_MS = 20_000;
const ROUTINE_WAIT_MS = 1_000;

// On startup the whole page is "new" to us. Everything is recorded in the raw
// feed, but only this many board-worthy lines are allowed onto the board —
// otherwise a first-ever run fires a Slack post and a phone push for every row
// on the page.
const SEED_BOARD_LIMIT = 30;

export interface RfsMessage {
  id: number;
  address?: string | null;
  message?: string | null;
  created_at?: string | null;
  capcode_alias?: string | null;
  agency_name?: string | null;
}

// "25 December 2026 18:06:01 ", which some receivers leave on the line.
const DATE_PREFIX_RE = /^(\d{1,2})\s+(\w+)\s+(\d{4})\s+(\d{2}:\d{2}:\d{2})\s+/;
/** The prefix is decoded off the air, so it can be a valid date and still wrong. */
const PREFIX_TRUST_MS = 15 * 60_000;
// One receiver ends its lines with its signal strength, sometimes garbled. Left
// on, "RSSI:" makes the parser read the page as the "KEY: value" layout and lose
// the job in it.
const RSSI_RE = /\s*\bRSSI\b.*$/i;

/** One message as a line for the feeder, or null if it has no text. */
export function toLine(m: RfsMessage): PagerLine | null {
  const text = (m.message ?? "").trim().replace(RSSI_RE, "");
  const raw = text.replace(DATE_PREFIX_RE, "").trim();
  if (!raw) return null;
  const heard = Date.parse(m.created_at ?? "");
  // When the page was sent is better than when it was decoded, if believable.
  const p = text.match(DATE_PREFIX_RE);
  const sent = p ? Date.parse(`${p[2]} ${p[1]} ${p[3]} ${p[4]}`) : NaN;
  const at = Math.abs(sent - heard) <= PREFIX_TRUST_MS ? sent : heard;
  const ok = Number.isFinite(at);
  return {
    raw,
    receivedAt: ok ? new Date(at).toISOString() : undefined,
    // Without a time it is recorded, but stamping it now() would scramble the board.
    boardEligible: ok,
    capcode: m.address ?? null,
    agency: m.agency_name ?? null,
    origin: m.capcode_alias ?? null,
  };
}

/**
 * Bar everything past the first `SEED_BOARD_LIMIT` board-worthy lines from the
 * board, given newest first. Junk doesn't count against the budget.
 */
function capBoardSeed(items: PagerLine[]): PagerLine[] {
  let budget = SEED_BOARD_LIMIT;
  return items.map((item) => {
    if (item.boardEligible === false || !passesBoardFilter(item.raw)) return item;
    if (budget > 0) {
      budget--;
      return item;
    }
    return { ...item, boardEligible: false };
  });
}

const isMessage = (m: unknown): m is RfsMessage => Number.isFinite((m as RfsMessage | null)?.id);

/** A page of the feed, newest first; the newest page unless told where to start. */
export async function fetchMessages(before?: RfsMessage, perPage = PER_PAGE): Promise<{ messages: RfsMessage[]; more: boolean }> {
  const params = new URLSearchParams({ per_page: String(perPage) });
  if (before?.created_at) {
    params.set("before_created_at", before.created_at);
    params.set("before_id", String(before.id));
  }
  const res = await fetch(`${API}/messages?${params}`, { headers: HEADERS, signal: AbortSignal.timeout(FEED_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = await res.json() as { data?: unknown; has_more?: unknown } | null;
  // Always has history, so nothing readable means the API has changed under us.
  const messages = Array.isArray(body?.data) ? body.data.filter(isMessage) : [];
  if (!messages.length) throw new Error("the message feed had no messages we could read");
  return { messages, more: body?.has_more === true };
}

/** Splits a Server-Sent Events body into its messages, whatever the chunks. */
export function sseReader(onData: (data: string) => void): (chunk: string) => void {
  let held = "";
  return (chunk) => {
    held = (held + chunk).replace(/\r\n/g, "\n");
    const events = held.split("\n\n");
    held = events.pop() ?? "";
    for (const event of events) {
      const data = event.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart());
      if (data.length) onData(data.join("\n"));
    }
  };
}

export function makeRfsPager(post: PostFn) {
  const seen = new Set<number>();
  /** Everything up to this id has been read. */
  let mark = 0;
  /** Messages may have gone by unseen since `mark`. */
  let behind = true;
  let filling: Promise<void> | null = null;
  let connected = false; // for the log: said once, and again after a fault

  /** Hand on the ones not seen before; given newest first, posted oldest first. */
  async function take(messages: RfsMessage[], seeding = false): Promise<void> {
    const fresh = messages.filter((m) => !seen.has(m.id));
    for (const m of fresh) seen.add(m.id);
    for (const id of seen) {
      if (seen.size <= 5_000) break;
      seen.delete(id);
    }
    const lines = fresh.map(toLine).filter((l): l is PagerLine => l !== null);
    if (!lines.length) return;
    recordMessage("rfspager", lines.length, newestPage(lines));
    await post((seeding ? capBoardSeed(lines) : lines).reverse(), "rfspager");
  }

  /** Read back from the newest message to the last one known. */
  async function readBack(): Promise<void> {
    const seeding = mark === 0;
    const found: RfsMessage[] = [];
    for (let page = 1; page <= (seeding ? 1 : MAX_PAGES); page++) {
      const { messages, more } = await fetchMessages(found[found.length - 1], seeding || page > 1 ? PER_PAGE : FIRST_PAGE);
      found.push(...messages);
      if (!more || messages.some((m) => m.id <= mark)) break;
    }
    const missed = found.filter((m) => m.id > mark);
    mark = Math.max(mark, ...found.map((m) => m.id));
    behind = false;
    recordOk("rfspager");
    if (seeding) console.log(`[rfspager] seeded with ${missed.length} message(s)`);
    await take(missed, seeding);
  }

  function fillGap(): Promise<void> {
    return filling ??= readBack()
      .catch((err) => {
        recordError("rfspager", err);
        console.error("[rfspager] message feed:", cleanError(err));
      })
      .finally(() => { filling = null; });
  }

  function onEvent(data: string): void {
    let m: unknown;
    try { m = JSON.parse(data); } catch { return; }
    if (!isMessage(m)) return;
    if (!behind) mark = Math.max(mark, m.id);
    // Not awaited: a slow database must not make the stream look idle.
    take([m]).catch((err) => console.error("[rfspager]", cleanError(err)));
  }

  /** Hold the stream open until it ends or goes quiet, either of which throws. */
  async function listen(): Promise<never> {
    const controller = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(new Error("the live stream went quiet")), IDLE_MS);
    };
    alive();
    try {
      const res = await fetch(`${API}/events`, { headers: { ...HEADERS, Accept: "text/event-stream" }, signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(`live stream: HTTP ${res.status}`);
      if (!connected) console.log("[rfspager] live stream connected");
      connected = true;
      const read = sseReader(onEvent);
      const decoder = new TextDecoder();
      // Only once connected, or what arrives in between is lost.
      behind = true;
      void fillGap();
      const body = res.body.getReader();
      for (;;) {
        const { done, value: chunk } = await body.read();
        if (done) break;
        alive();
        recordOk("rfspager");
        read(decoder.decode(chunk, { stream: true }));
        if (behind) void fillGap(); // the last attempt failed
      }
      throw new Error("the live stream closed");
    } finally {
      clearTimeout(timer);
      controller.abort();
    }
  }

  /** Listen once; how long to wait before the next time. `tries`: faults so far. */
  async function once(tries: number): Promise<{ wait: number; tries: number }> {
    const started = Date.now();
    try {
      return await listen();
    } catch (err) {
      if (Date.now() - started >= ROUTINE_MS) return { wait: ROUTINE_WAIT_MS, tries: 0 };
      const wait = Math.min(RETRY_MIN_MS * 2 ** tries, RETRY_MAX_MS);
      connected = false;
      recordError("rfspager", err, Date.now() + wait);
      console.warn(`[rfspager] ${cleanError(err)}; reconnecting in ${wait / 1000}s`);
      // Without the stream this is a slow poll, so pages still get through.
      behind = true;
      await fillGap();
      return { wait, tries: tries + 1 };
    }
  }

  return { listen, fillGap, once };
}

export async function pollRfsPager(post: PostFn): Promise<void> {
  const source = makeRfsPager(post);
  for (let tries = 0; ;) {
    const next = await source.once(tries);
    tries = next.tries;
    await new Promise((r) => setTimeout(r, next.wait));
  }
}
