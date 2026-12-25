import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { parsePagerMessage } from "../lib/parser";
import type { PagerLine } from "./poster";
import { makeRfsPager, sseReader, toLine, type RfsMessage } from "./sources/rfspager";

const JOB = "SHSILVE1 - 26-139590 - Backyard fire - FIRECALL - 335 TAYLORS RD,SILVERDALE,WOLLONDILLY (NSW),2752 - [150.624211,-33.926914]";
const msg = (id: number, message = `MSG ${id}`): RfsMessage => ({
  id, message, address: "1440128", capcode_alias: "Silverdale Brigade", agency_name: "Southern Highlands",
  created_at: new Date(Date.UTC(2026, 11, 25, 7, 6, 13) + id * 1000).toISOString(),
});

test("a message keeps its text, origin and the time it was sent", () => {
  const at = Date.parse(msg(0).created_at!);
  const sent = new Date(at - 12_000);
  const p = (n: number) => String(n).padStart(2, "0");
  const prefix = `${sent.getDate()} December ${sent.getFullYear()} ${p(sent.getHours())}:${p(sent.getMinutes())}:${p(sent.getSeconds())} `;
  assert.deepEqual(toLine(msg(0, prefix + JOB)), {
    raw: JOB, receivedAt: sent.toISOString(), boardEligible: true,
    capcode: "1440128", agency: "Southern Highlands", origin: "Silverdale Brigade",
  });
  assert.equal(toLine(msg(0, `1 January 2019 03:00:00 ${JOB}`))!.receivedAt, new Date(at).toISOString(), "a misread date isn't believed");
  assert.equal(toLine({ id: 1, message: JOB })!.boardEligible, false, "no time, so not for the board");
  assert.equal(toLine(msg(0, "  ")), null);
});

test("the receiver that adds its signal strength doesn't cost us the job", () => {
  for (const tail of [" RSSI: 91 ", " RSSI#U*U*Wknu?wz_"]) {
    for (const prefix of ["25 DECEMBER 202618:06:01 ", "25 DECEMBER 2026 18:06:01 "]) {
      const inc = parsePagerMessage(toLine(msg(0, prefix + JOB.toUpperCase() + tail))!.raw)!;
      assert.deepEqual([inc.incidentNo, inc.unit, inc.type], ["26-139590", "SHSILVE1", "BACKYARD FIRE"]);
      assert.ok(inc.coords);
    }
  }
});

test("events are read whole, however the stream is cut up", () => {
  const got: string[] = [];
  const read = sseReader((d) => got.push(d));
  for (const c of `: connected\n\ndata: {"id":1}\r\n\r\n: keepalive\n\ndata: {"id":2}\n\ndata: {"id"`) read(c);
  assert.deepEqual(got, ['{"id":1}', '{"id":2}']);
});

/** The API in miniature: a feed, and a stream the test writes to. */
function api(t: TestContext) {
  for (const m of ["log", "warn", "error"] as const) t.mock.method(console, m, () => {});
  const w = { feed: [] as RfsMessage[], feedDown: false, asked: [] as string[], push: (_: string) => {}, end: () => {} };
  t.mock.method(globalThis, "fetch", async (input: unknown) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/events")) {
      return new Response(new ReadableStream({ start(c) {
        w.push = (s) => c.enqueue(new TextEncoder().encode(s));
        w.end = () => c.close();
        w.push(": connected\n\n");
      } }));
    }
    w.asked.push(url.searchParams.get("before_id") ?? "newest");
    if (w.feedDown) return new Response("", { status: 503 });
    const before = Number(url.searchParams.get("before_id") ?? Infinity);
    const size = Number(url.searchParams.get("per_page"));
    const older = w.feed.filter((m) => m.id < before).sort((a, b) => b.id - a.id);
    return Response.json({ data: older.slice(0, size), has_more: older.length > size });
  });
  const posted: PagerLine[] = [];
  const source = makeRfsPager(async (lines) => { posted.push(...lines); });
  return { w, posted, source, texts: () => posted.map((l) => l.raw), settle: () => new Promise((r) => setTimeout(r, 20)) };
}
const event = (m: RfsMessage) => `data: ${JSON.stringify(m)}\n\n`;
const ids = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => msg(from + i));

test("live messages are passed on once, and a gap is filled after reconnecting", async (t) => {
  const { w, source, texts, settle } = api(t);
  w.feed = ids(1, 3);
  let closed = assert.rejects(source.listen(), /closed/);
  await settle();
  assert.deepEqual(texts(), ["MSG 1", "MSG 2", "MSG 3"], "seeded, oldest first");
  w.push(event(msg(4)) + event(msg(4)));
  await settle();
  assert.deepEqual(texts().slice(3), ["MSG 4"]);
  w.end();
  await closed;

  // More than one page of the feed goes by while disconnected.
  w.feed = ids(1, 154);
  w.asked = [];
  closed = assert.rejects(source.listen(), /closed/);
  w.push(event(msg(155))); // arrives before the gap has been read
  await settle();
  assert.deepEqual(w.asked, ["newest", "130", "30"], "stops at what it already has");
  assert.deepEqual([...texts()].sort(), ids(1, 155).map((m) => m.message).sort());
  w.end();
  await closed;
});

test("a gap that couldn't be filled is tried again while the stream carries on", async (t) => {
  const { w, source, texts, settle } = api(t);
  w.feed = ids(1, 2);
  w.feedDown = true;
  const closed = assert.rejects(source.listen(), /closed/);
  await settle();
  w.push(event(msg(3)));
  await settle();
  assert.deepEqual(texts(), ["MSG 3"]);
  w.feedDown = false;
  w.push(": keepalive\n\n");
  await settle();
  assert.deepEqual([...texts()].sort(), ["MSG 1", "MSG 2", "MSG 3"]);
  w.end();
  await closed;
});

test("a stream ending after its usual 30 seconds is routine; one that won't start backs off and polls", async (t) => {
  const { w, source, texts } = api(t);
  w.feed = ids(1, 2);
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  const flush = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
  const routine = source.once(3);
  await flush();
  now += 30_000;
  w.end();
  assert.deepEqual(await routine, { wait: 1_000, tries: 0 });

  const faulty = source.once(2);
  await flush();
  w.feed = ids(1, 3);
  w.end(); // straight away
  assert.deepEqual(await faulty, { wait: 20_000, tries: 3 });
  assert.deepEqual(texts(), ["MSG 1", "MSG 2", "MSG 3"], "and the feed was still read");
});

test("a first run doesn't announce the whole backlog", async (t) => {
  const { w, source, posted } = api(t);
  w.feed = Array.from({ length: 60 }, (_, i) => msg(i + 1, JOB.replace("139590", String(139000 + i))));
  await source.fillGap();
  assert.equal(posted.length, 60);
  assert.equal(posted.filter((l) => l.boardEligible).length, 30);
  assert.ok(posted[59].boardEligible && !posted[0].boardEligible, "the newest are the ones kept");
});
