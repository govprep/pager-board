// broadcast(): the opt-in statewide push used by the daily fire danger summary.
// It ignores area prefs, but goes through the same ledger and queue as incident
// alerts, from a separate short-lived process.
//
// Registered twice: against the in-memory fake (feeder/broadcast.test.ts) and against real
// Postgres (test/push-broadcast.sql.test.ts).

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { captureSends, httpError, type TestDb } from "./push-testkit";
import { broadcast, flushPushes } from "./push";

export function broadcastScenarios(makeDb: () => Promise<TestDb>): void {
  let t: TestDb;
  before(async () => { t = await makeDb(); });
  after(() => t.close());
  beforeEach(() => t.reset());

  const NOTE = {
    title: "🔥 PM ratings are in.", body: "HIGH about the Northern Slopes tomorrow.",
    tag: "fire-ratings", issue: "Issued at 4:15 pm EDT on Friday 25 December 2026",
  };
  const FAST = { waitMs: 300, pollMs: 20 };
  const digest = { fire_digest: true, alert_all: false };

  test("reaches every device that opted in, and no other", async () => {
    await t.device("a", digest);
    await t.device("b", digest);
    await t.device("opted-out");
    const sent = captureSends();
    assert.equal(await broadcast(t.client(), NOTE, FAST), 2);
    assert.deepEqual(sent.map((s) => s.to).sort(), ["a", "b"]);
    const { options, to: _to, ...note } = sent[0];
    assert.deepEqual(note, { title: NOTE.title, body: NOTE.body, url: "/", tag: "fire-ratings" });
    assert.equal(options.urgency, "normal");
    assert.ok(options.TTL > 5.9 * 3600 && options.TTL <= 6 * 3600);
  });

  test("skips revoked devices and revoked members", async () => {
    await t.device("live", digest);
    const revoked = await t.device("revoked-device", digest);
    await t.device("revoked-member", digest);
    await t.update("member_devices", { id: revoked }, { revoked_at: new Date().toISOString() });
    await t.update("members", { label: "revoked-member" }, { revoked_at: new Date().toISOString() });
    const sent = captureSends();
    assert.equal(await broadcast(t.client(), NOTE, FAST), 1);
    assert.deepEqual(sent.map((s) => s.to), ["live"]);
  });

  test("counts only devices actually reached", async () => {
    for (const name of ["ok", "gone", "refused", "busy"]) await t.device(name, digest);
    captureSends((to) => {
      if (to === "gone") throw httpError(410);
      if (to === "refused") throw httpError(400);
      if (to === "busy") throw httpError(503);
    });
    assert.equal(await broadcast(t.client(), NOTE, FAST), 1);
    assert.equal((await t.ledger()).find((r) => r[0] === "busy")![2], "pending", "left for the feeder to finish");
    assert.equal((await t.rows("push_subscriptions", { endpoint: "https://fcm.googleapis.com/gone" })).length, 0);
  });

  test("waits out a brief failure rather than exiting on it", async () => {
    await t.device("a", digest);
    captureSends((_, nth) => { if (nth === 1) throw httpError(503); });
    const reached = broadcast(t.client(), NOTE, { waitMs: 5_000, pollMs: 20 });
    while (!(await t.rows("push_deliveries", { last_status: 503 })).length) await new Promise((r) => setTimeout(r, 10));
    await t.update("push_deliveries", {}, { next_attempt_at: new Date(Date.now() - 1000).toISOString() });
    assert.equal(await reached, 1);
  });

  test("the second cron run of an issue sends nothing new; the next issue does", async () => {
    await t.device("a", digest);
    const sent = captureSends();
    assert.equal(await broadcast(t.client(), NOTE, FAST), 1);
    assert.equal(await broadcast(t.client(), NOTE, FAST), 1);
    assert.equal(sent.length, 1);
    await broadcast(t.client(), { ...NOTE, issue: "tomorrow" }, FAST);
    assert.equal(sent.length, 2);
  });

  test("alongside a running feeder, whoever claims a row, it goes once and is counted", async () => {
    for (let i = 0; i < 10; i++) await t.device(`d${i}`, digest);
    const sent = captureSends(() => new Promise((r) => setTimeout(r, 20)));
    const feeder = t.client();
    let done = false;
    const draining = (async () => { while (!done) { await flushPushes(feeder); await new Promise((r) => setTimeout(r, 1)); } })();
    const n = await broadcast(t.client(), NOTE, { waitMs: 5_000, pollMs: 20 });
    done = true;
    await draining;
    assert.equal(n, 10);
    assert.equal(sent.length, 10);
  });

  test("throws if nothing could be queued, so the caller won't record it as done", async () => {
    await t.device("a", digest);
    captureSends();
    const db = t.client((what) => { if (what === "upsert push_deliveries") throw new Error("database down"); });
    await assert.rejects(broadcast(db, NOTE, FAST), /database down/);
  });
}
