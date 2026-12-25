import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { fakeDb } from "../test/health-fakedb";
import { cleanError, createHealth, health, installShutdown } from "./health";
import { makeApiPoller, pollPagerMonApi } from "./sources/pagermon-api";
import { wireSocketHealth, type LiveInstance } from "./sources/pagermon-live";
import { makeTelegramPoller, pollTelegram } from "./sources/telegram";

const T0 = Date.parse("2026-12-25T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();
const get = (source: string, h = health) => h.rows().find((r) => r.source === source);

test("buffer is saved, survives a restart and never loses history", async () => {
  const { db, tables } = fakeDb();
  let clock = T0;
  const first = createHealth(() => clock);
  first.recordMessage("pocsag", 2);
  first.recordError("forcequit", new Error("getaddrinfo ENOTFOUND x"));
  await first.flush(db, ["pocsag", "forcequit", "telegram"]);

  const read = async (s: string) => tables.feeder_health.find((r) => r.source === s)!;
  assert.equal((await read("pocsag")).last_message_at, iso(T0));
  assert.equal((await read("pocsag")).detail.messages, 2);
  assert.equal((await read("forcequit")).last_ok_at, null);
  assert.match((await read("forcequit")).last_error, /ENOTFOUND/);
  assert.ok(await read("telegram"), "a source that has said nothing still has a row");
  assert.equal((await read("_feeder")).detail.startedAt, iso(T0));

  // Restart: a new process that has only seen an error must keep the old ok.
  clock = T0 + 3_600_000;
  const second = createHealth(() => clock);
  second.recordError("pocsag", "disconnected");
  await second.flush(db, ["pocsag", "forcequit"]);
  const p = await read("pocsag");
  assert.equal(p.last_ok_at, iso(T0));
  assert.equal(p.last_error, "disconnected");
  assert.match((await read("telegram")).detail.off, /no longer/i, "a removed source must not alarm forever");
});

test("a failed first read never overwrites stored history", async () => {
  let writes = 0;
  const db = { from: () => ({
    select: async () => ({ data: null, error: { message: "down" } }),
    upsert: async () => { writes++; return { error: null }; },
  }) } as never;
  const h = createHealth();
  h.recordOk("pocsag");
  await h.flush(db, ["pocsag"]);
  assert.equal(writes, 0);
});

test("recording and flushing never throw", async () => {
  const h = createHealth();
  const nasty = { get message() { throw new Error("gotcha"); }, toString() { throw new Error("gotcha"); } };
  h.recordError("x", nasty);
  h.recordMessage("x", NaN);
  await h.flush({ from() { throw new Error("boom"); } } as never, ["x"]);
});

test("a seeded backlog carries its own page time and never moves the clock back", () => {
  const h = createHealth(() => T0);
  h.recordError("rfspager", "no rows");
  h.recordMessage("rfspager", 0);
  assert.equal(get("rfspager", h)!.last_ok_at, null, "no messages is no evidence of contact");
  h.recordMessage("rfspager", 40, T0 - 5_000_000);
  assert.equal(get("rfspager", h)!.last_message_at, iso(T0 - 5_000_000));
  assert.equal(get("rfspager", h)!.last_ok_at, iso(T0));
  h.recordMessage("rfspager", 1, T0 + 999_999);
  assert.equal(get("rfspager", h)!.last_message_at, iso(T0), "a future page time is clamped");
  h.recordMessage("rfspager", 1, T0 - 9_000_000);
  assert.equal(get("rfspager", h)!.last_message_at, iso(T0));
});

test("stored errors name the cause and hide proxy passwords", () => {
  assert.equal(cleanError(Object.assign(new TypeError("fetch failed"), { cause: { code: "ENOTFOUND" } })), "fetch failed (ENOTFOUND)");
  assert.equal(cleanError(Object.assign(new Error("xhr poll error"), { description: 403 })), "xhr poll error (403)");
  assert.doesNotMatch(cleanError(new Error('got "http://bob:hunter2@host:1"')), /hunter2|bob/);
  assert.ok(cleanError("x".repeat(9999)).length <= 300);
});

const inst: LiveInstance = { label: "t-api", baseUrl: "https://pager.example", transport: "api" };

test("API source: ok, message and failure are three different things", async () => {
  const answers: (() => unknown)[] = [
    () => ({ messages: [{ id: 1, message: "page", timestamp: T0 / 1000 }] }),
    () => ({ messages: [{ id: 1, message: "page" }] }),
    () => { throw new Error("getaddrinfo ENOTFOUND pager.example"); },
    () => ({ error: "nope" }),
  ];
  const p = makeApiPoller(async () => {}, inst, { fetchJson: async () => answers.shift()!() });
  await p.tick();
  const seeded = get("t-api")!;
  assert.equal(seeded.last_message_at, iso(Math.min(T0, Date.now())));
  await p.tick();
  assert.equal(get("t-api")!.last_message_at, seeded.last_message_at, "an empty poll is not a message");
  assert.equal(get("t-api")!.last_error, null);
  await p.tick();
  assert.match(get("t-api")!.last_error!, /ENOTFOUND/);
  await p.tick();
  assert.match(get("t-api")!.last_error!, /unexpected answer/i);
});

test("a source switched off on purpose reads as off", async () => {
  await pollPagerMonApi(async () => {}, { ...inst, label: "t-off", disabled: "needs a proxy" });
  assert.match(String(get("t-off")!.detail.off), /needs a proxy/);
  assert.equal(get("t-off")!.last_error, null);

  const keys = ["TG_API_ID", "TG_API_HASH", "TG_SESSION", "TG_GROUP"];
  const before = keys.map((k) => process.env[k]);
  keys.forEach((k) => delete process.env[k]);
  try { await pollTelegram(async () => {}); } finally {
    keys.forEach((k, i) => { if (before[i] !== undefined) process.env[k] = before[i]; });
  }
  assert.match(String(get("telegram")!.detail.off), /TG_SESSION/);
});

test("an unusable proxy is a fault, not a choice", async () => {
  await pollPagerMonApi(async () => {}, { ...inst, label: "t-proxy", proxy: "http://u:p@h:1" });
  assert.equal(get("t-proxy")!.detail.off, undefined);
  assert.match(get("t-proxy")!.last_error!, /socks/i);
});

test("socket: connected is ok, never a message; our own redial is not an error", () => {
  const socket = Object.assign(new EventEmitter(), { connected: false });
  const beat = wireSocketHealth(socket, "t-sock");
  beat();
  assert.equal(get("t-sock"), undefined, "a socket that is not connected is not ok");
  socket.connected = true;
  socket.emit("connect");
  beat();
  assert.ok(get("t-sock")!.last_ok_at);
  assert.equal(get("t-sock")!.last_message_at, null);
  socket.emit("disconnect", "io client disconnect");
  assert.equal(get("t-sock")!.last_error, null);
  socket.emit("disconnect", "ping timeout");
  assert.match(get("t-sock")!.last_error!, /ping timeout/);
  socket.emit("connect_error", new Error("websocket error"));
  assert.match(get("t-sock")!.last_error!, /websocket error/);
});

test("telegram: a flood wait is recorded with its retry time and adds no calls", async () => {
  let connects = 0, polls = 0, fail = true;
  let clock = T0;
  const seen: unknown[] = [];
  const p = makeTelegramPoller({
    connect: async () => { connects++; },
    poll: async () => { polls++; if (fail) throw Object.assign(new Error("A wait of 452 seconds is required"), { seconds: 452 }); },
    teardown: async () => {}, now: () => clock, timeoutMs: 1000, log: () => {},
    onOk: () => seen.push("ok"),
    onError: (_e, retryAt) => seen.push(retryAt),
  });
  await p.tick();
  await p.tick();
  assert.deepEqual([connects, polls], [1, 1]);
  assert.deepEqual(seen, [T0 + 482_000]);
  fail = false; clock += 482_000;
  await p.tick();
  assert.deepEqual(seen, [T0 + 482_000, "ok"]);
});

test("shutdown saves once, exits promptly, and cannot be hung by the database", async () => {
  const proc = Object.assign(new EventEmitter(), { exits: [] as number[], exit(c: number) { this.exits.push(c); } });
  let stops = 0;
  installShutdown(proc as never, () => { stops++; return new Promise(() => {}); }, 40);
  const t = Date.now();
  proc.emit("SIGINT");
  proc.emit("SIGTERM");
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(stops, 1);
  assert.ok(proc.exits.length >= 1 && Date.now() - t < 1000);

  const quick = Object.assign(new EventEmitter(), { exits: [] as number[], exit(c: number) { this.exits.push(c); } });
  installShutdown(quick as never, async () => { throw new Error("db"); }, 5000);
  quick.emit("SIGTERM");
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(quick.exits, [0]);
});
