import test from "node:test";
import assert from "node:assert/strict";
import {
  buildReport, explainError, pushProblem, sourceHealth, SOURCE_RULES, FEEDER_STALE_MS,
  type HealthRow, type PushCounts,
} from "./health-status";
import { SILENCE_MS } from "../feeder/sources/pagermon-live";
import { DEFAULT_POLL_MS as API_POLL } from "../feeder/sources/pagermon-api";
import { DEFAULT_POLL_MS as RFS_POLL } from "../feeder/sources/rfspager";
import { DEFAULT_POLL_MS as OWN_POLL } from "../feeder/sources/pagermon";
import { TG_BACKOFF_BASE_MS } from "../feeder/sources/telegram";

const MIN = 60_000, H = 60 * MIN;
const NOW = Date.parse("2026-12-25T03:00:00+11:00");
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const row = (source: string, o: Partial<HealthRow> = {}): HealthRow => ({
  source, last_ok_at: ago(MIN), last_message_at: ago(5 * MIN), last_error: null,
  last_error_at: null, detail: {}, updated_at: ago(10_000), ...o,
});
const feeder = (o: Partial<HealthRow> = {}, upMs = 48 * H) =>
  row("_feeder", { last_ok_at: ago(10_000), last_message_at: null, detail: { startedAt: ago(upMs) }, ...o });
const one = (r: HealthRow, f = feeder()) => sourceHealth(r, f, NOW);
const push: PushCounts = { sent: 100, failed: 0, expired: 0, pending: 0, oldestPendingSeconds: null, medianLatencySeconds: 3 };

test("a source in contact and hearing pages is ok", () => {
  assert.equal(one(row("pocsag")).status, "ok");
});

test("overnight quiet is never a failure, right up to most of a day", () => {
  for (const source of Object.keys(SOURCE_RULES))
    for (const hours of [3, 6, 10, 23])
      assert.equal(one(row(source, { last_message_at: ago(hours * H) })).status, "quiet", `${source} ${hours}h`);
});

test("connected but silent for over a day is a fault, and says it is still connected", () => {
  const s = one(row("pocsag", { last_message_at: ago(26 * H) }));
  assert.equal(s.status, "failing");
  assert.match(s.reason, /connected/i);
  assert.equal(s.failingForMs, 26 * H);
});

test("old pages from before a long feeder outage are not blamed on the source", () => {
  assert.equal(one(row("pocsag", { last_message_at: ago(48 * H) }), feeder({}, 10 * MIN)).status, "quiet");
});

test("one failed attempt is not a failing source; lasting loss of contact is", () => {
  const err = { last_error: "HTTP 502", last_error_at: ago(1000) };
  const blip = one(row("rfspager", { ...err, last_ok_at: ago(2 * MIN) }));
  assert.equal(blip.status, "ok");
  assert.match(blip.reason, /retry/i);
  const down = one(row("rfspager", { ...err, last_ok_at: ago(2 * H) }));
  assert.equal(down.status, "failing");
  assert.match(down.reason, /2 h/);
  assert.match(down.reason, /HTTP 502/);
});

test("forcequit's DNS failure is failing in plain English, even with no history", () => {
  const s = one(row("forcequit", { last_ok_at: null, last_message_at: null,
    last_error: "getaddrinfo ENOTFOUND pager.forcequit.xyz", last_error_at: ago(1000) }));
  assert.equal(s.status, "failing");
  assert.match(s.reason, /DNS/);
  assert.equal(s.failingForMs, null, "no working history, so no outage length to claim");
});

test("off is off, whatever its old timestamps and errors say", () => {
  const s = one(row("telegram", { detail: { off: "Not set up." }, last_ok_at: null, last_error: "x", last_error_at: ago(1) }));
  assert.equal(s.status, "off");
  assert.equal(s.reason, "Not set up.");
});

test("a Telegram flood wait says to leave it alone", () => {
  const s = one(row("telegram", { last_ok_at: ago(H), last_error: "A wait of 452 seconds is required (caused by InvokeWithLayer)", last_error_at: ago(MIN), detail: { retryAt: ago(-7 * MIN) } }));
  assert.equal(s.status, "failing");
  assert.match(s.reason, /Next try in 7 min/);
  assert.match(s.reason, /restart/i);
});

test("a source that has said nothing gets a grace period, then fails", () => {
  const blank = row("pocsag", { last_ok_at: null, last_message_at: null });
  assert.equal(one(blank, feeder({}, MIN)).status, "quiet");
  assert.equal(one(blank, feeder({}, H)).status, "failing");
});

test("a stopped feeder makes every active source unknown, not ok", () => {
  const dead = feeder({ last_ok_at: ago(FEEDER_STALE_MS + 1), updated_at: ago(FEEDER_STALE_MS + 1) });
  const r = buildReport([dead, row("pocsag"), row("telegram", { detail: { off: "Not set up." } })], push, NOW);
  assert.equal(r.feeder.stale, true);
  assert.equal(r.overall.level, "down");
  assert.match(r.overall.sentence, /feeder/i);
  assert.deepEqual(r.sources.map((s) => s.status).sort(), ["off", "stale"]);
  assert.equal(r.problems.length, 1, "one cause, one problem");
});

test("no feeder row at all is stale too", () => {
  const r = buildReport([], push, NOW);
  assert.equal(r.feeder.stale, true);
  assert.equal(r.feeder.upAt, null);
});

test("overall sentence and ordering put trouble first", () => {
  assert.equal(buildReport([feeder(), row("pocsag"), row("telegram")], push, NOW).overall.level, "ok");
  const r = buildReport([feeder(), row("pocsag"), row("telegram", { last_ok_at: ago(5 * H) })], push, NOW);
  assert.equal(r.overall.level, "warning");
  assert.equal(r.sources[0].source, "telegram");
  assert.equal(r.problems[0].key, "telegram");
  const none = buildReport([feeder(), row("pocsag", { last_ok_at: ago(5 * H) })], push, NOW);
  assert.equal(none.overall.level, "down");
});

test("push trouble needs a pattern, not one bad phone", () => {
  assert.equal(pushProblem(push), null);
  assert.equal(pushProblem({ ...push, failed: 2 }), null);
  assert.equal(pushProblem({ ...push, sent: 500, failed: 5 }), null);
  assert.equal(pushProblem({ ...push, pending: 1, oldestPendingSeconds: 1500 }), null);
  assert.match(pushProblem({ ...push, sent: 2, failed: 5 })!.title, /fail/i);
  assert.match(pushProblem({ ...push, sent: 2, expired: 5 })!.title, /fail/i);
  assert.match(pushProblem({ ...push, pending: 8, oldestPendingSeconds: 900 })!.title, /back/i);
});

test("thresholds leave room for several attempts at each source's real pace", () => {
  assert.ok(SOURCE_RULES.pagermon.failAfterMs >= 5 * OWN_POLL);
  assert.ok(SOURCE_RULES.rfspager.failAfterMs >= 5 * RFS_POLL);
  assert.ok(SOURCE_RULES.forcequit.failAfterMs >= 5 * API_POLL);
  // Waits of 1+2+4+8 min: four attempts before anyone is told.
  assert.ok(SOURCE_RULES.telegram.failAfterMs >= 15 * TG_BACKOFF_BASE_MS);
  // A watchdog redial is routine and must be long over before "quiet" shows.
  for (const r of Object.values(SOURCE_RULES)) assert.ok(r.quietAfterMs > 2 * SILENCE_MS);
});

test("errors are explained, and unknown ones passed through", () => {
  assert.match(explainError("fetch failed (EAI_AGAIN)"), /DNS/);
  assert.match(explainError("connect ECONNREFUSED 127.0.0.1:1080"), /refused/);
  assert.match(explainError("HTTP 403"), /403/);
  assert.match(explainError("getMessages timed out after 60000ms"), /answer in time/);
  assert.match(explainError("weird"), /weird/);
});
