// The delivery queue: claiming, retrying, and not letting one bad push service
// hurt anyone else.
//
// Registered twice: against the in-memory fake (feeder/push-queue.test.ts) and against real
// Postgres (test/push-queue.sql.test.ts).

import test, { after, before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { captureSends, httpError, type TestDb } from "./push-testkit";
import { flushPushes, pushPending } from "./push";
import { PushQueue, backoffMs, retryAfterMs, topicFor } from "./push-queue";
import { inQuietHours, sydneyMinutes } from "./push-rules";

export function queueScenarios(makeDb: () => Promise<TestDb>): void {
  let t: TestDb;
  before(async () => { t = await makeDb(); });
  after(() => t.close());
  beforeEach(() => t.reset());

  const JOB = "CMEASCR1 - 26-000001 - Structure fire - FIRECALL - RINGWOOD RD,WONGA PARK,KIAMA (NSW),2533";
  const row = async () => (await t.rows("push_deliveries"))[0];
  const wait = async () => (Date.parse((await row()).next_attempt_at) - Date.now()) / 1000;
  const makeDue = () => t.update("push_deliveries", {}, { next_attempt_at: new Date(Date.now() - 1000).toISOString() });

  test("429 then success: honours Retry-After, then delivers", async () => {
    await t.device("phone");
    const sent = captureSends((_, nth) => { if (nth === 1) throw httpError(429, { "retry-after": "40" }); });
    const db = t.client();
    await pushPending(db, [await t.page(JOB)]);
    await flushPushes(db);

    let d = await row();
    assert.equal(d.status, "pending");
    assert.equal(d.last_status, 429);
    assert.ok((await wait()) > 35, "waits as long as it was asked to");
    assert.ok((await t.rows("push_subscriptions"))[0].last_failure_at);

    await flushPushes(db);
    assert.equal(sent.length, 0, "not before then");
    await makeDue();
    await flushPushes(db);
    d = await row();
    assert.deepEqual([sent.length, d.status, d.attempts, d.last_status, d.last_error], [1, "sent", 2, 201, null]);
    const [sub] = await t.rows("push_subscriptions");
    assert.ok(sub.last_success_at);
    assert.equal(sub.last_error, "HTTP 429", "kept: it explains last_failure_at");
  });

  test("a Retry-After longer than the alert is good for still leaves one more try", async () => {
    await t.device("phone");
    captureSends(() => { throw httpError(503, { "retry-after": "86400" }); });
    const db = t.client();
    await pushPending(db, [await t.page(JOB)]);
    await flushPushes(db);
    const d = await row();
    assert.equal(d.status, "pending");
    const spare = Date.parse(d.expires_at) - Date.parse(d.next_attempt_at);
    assert.ok(spare > 50_000 && spare < 70_000, String(spare));
  });

  test("stopping finishes the sends under way, hands back the rest and claims no more", async () => {
    // One push service takes 20 at a time, so five of these are waiting their turn.
    for (let i = 0; i < 25; i++) {
      const device_id = await t.device(`p${i}`);
      await t.insert("push_deliveries", { device_id, group_key: "g", kind: "new", dedupe_key: "k", expires_at: new Date(Date.now() + 600_000).toISOString() });
    }
    let release = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    let started = 0;
    captureSends(async () => { started++; await gate; });
    const queue = new PushQueue(t.client());
    await queue.kick();
    for (let i = 0; i < 400 && started < 20; i++) await new Promise((r) => setTimeout(r, 5));
    const stopped = queue.stop();
    release();
    await stopped;
    await queue.drain();
    const rows = await t.rows("push_deliveries");
    assert.equal(started, 20);
    assert.equal(rows.filter((r) => r.status === "sent").length, 20);
    const back = rows.filter((r) => r.status === "pending");
    assert.ok(back.length === 5 && back.every((r) => Date.parse(r.next_attempt_at) <= Date.now() + 1000), "due again at once");
  });

  test("5xx and network errors back off and stay pending", async () => {
    await t.device("phone");
    captureSends((_, nth) => { throw nth === 1 ? httpError(503) : new Error("ECONNRESET"); });
    const db = t.client();
    await pushPending(db, [await t.page(JOB)]);
    await flushPushes(db);
    assert.equal((await row()).status, "pending");
    await makeDue();
    await flushPushes(db);
    const d = await row();
    assert.deepEqual([d.status, d.attempts, d.last_status, d.last_error], ["pending", 2, null, "ECONNRESET"]);
    assert.ok((await wait()) > 5);
  });

  test("last_error is a bare code, whatever the service or the socket said", async () => {
    await t.device("phone");
    const failures: Array<[Error, string]> = [
      [Object.assign(httpError(403), { body: "expired JWT, generated too long ago" }), "HTTP 403"],
      [Object.assign(new Error("connect ETIMEDOUT 1.2.3.4:443"), { code: "ETIMEDOUT" }), "ETIMEDOUT"],
      [new Error("Socket timeout"), "ETIMEDOUT"],
    ];
    const db = t.client();
    for (const [i, [failure, code]] of failures.entries()) {
      captureSends(() => { throw failure; });
      await pushPending(db, [await t.page(JOB.replace("000001", `00001${i}`))]);
      await flushPushes(db);
      assert.equal((await t.rows("push_subscriptions"))[0].last_error, code);
      assert.equal((await t.rows("push_deliveries")).at(-1)!.last_error, code);
    }
  });

  test("a test push carries its tag through untouched", async () => {
    const device_id = await t.device("phone");
    const tag = "test:3f2b8c1e-0000-4000-8000-000000000000";
    await t.insert("push_deliveries", {
      device_id, group_key: tag, kind: "test", dedupe_key: tag, expires_at: new Date(Date.now() + 300_000).toISOString(),
      payload: { title: "Test alert", body: "b", url: "/", tag },
    });
    const sent = captureSends();
    await flushPushes(t.client());
    assert.deepEqual(sent.map((s) => [s.tag, s.options.urgency]), [[tag, "high"]]);
  });

  test("410 retires the endpoint; other 4xx fails but keeps it", async () => {
    await t.device("gone");
    await t.device("refused");
    await t.device("fine");
    const sent = captureSends((to) => {
      if (to === "gone") throw httpError(410);
      if (to === "refused") throw httpError(400);
    });
    const db = t.client();
    await pushPending(db, [await t.page(JOB)]);
    await flushPushes(db);
    assert.deepEqual(sent.map((s) => s.to), ["fine"]);
    assert.deepEqual((await t.ledger()).sort(), [["fine", "new", "sent"], ["gone", "new", "failed"], ["refused", "new", "failed"]]);
    assert.deepEqual((await t.rows("push_subscriptions")).map((r) => r.endpoint.split("/").pop()), ["fine", "refused"]);
  });

  test("a phone that swapped endpoints mid-send gets the alert on its new one", async () => {
    const id = await t.device("old");
    const sent = captureSends(async (to) => {
      if (to !== "old") return;
      const [{ p256dh, auth }] = await t.rows("push_subscriptions");
      await t.insert("push_subscriptions", { endpoint: "https://fcm.googleapis.com/new", p256dh, auth, device_id: id });
      throw httpError(410);
    });
    const db = t.client();
    await pushPending(db, [await t.page(JOB)]);
    await flushPushes(db);
    await makeDue();
    await flushPushes(db);
    assert.deepEqual(sent.map((s) => s.to), ["new"]);
    assert.equal((await row()).status, "sent");
  });

  test("an unusable stored subscription is refused without a request", async () => {
    await t.device("a", { endpoint: "https://127.0.0.1/private" });
    await t.device("b", { auth: "bad" });
    const sent = captureSends();
    const db = t.client();
    await pushPending(db, [await t.page(JOB)]);
    await flushPushes(db);
    assert.equal(sent.length, 0);
    const rows = await t.rows("push_deliveries");
    assert.deepEqual(rows.map((r) => [r.status, r.last_error]), Array(2).fill(["failed", "invalid stored subscription"]));
  });

  test("a hung push service delays neither other services nor the next job", async () => {
    for (let i = 0; i < 25; i++) await t.device(`hung${i}`, { endpoint: `https://web.push.apple.com/hung${i}` });
    await t.device("android");
    let release!: () => void;
    const hang = new Promise<void>((r) => { release = r; });
    const sent = captureSends((to) => (to.startsWith("hung") ? hang : undefined));
    const db = t.client();

    const started = Date.now();
    await pushPending(db, [await t.page(JOB)]);
    await pushPending(db, [await t.page(JOB.replace("26-000001", "26-000002"))]);
    while (sent.length < 2 && Date.now() - started < 5_000) await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(sent.map((s) => [s.to, s.tag]), [["android", "26-000001"], ["android", "26-000002"]]);

    release();
    await flushPushes(db);
    assert.equal(sent.length, 52, "and the rest arrive when it recovers");
  });

  test("sends carry TTL, urgency and topic, and never the bookkeeping", async () => {
    await t.device("phone");
    const sent = captureSends();
    const db = t.client();
    await pushPending(db, [await t.page(JOB, { received_at: new Date(Date.now() - 10 * 60_000).toISOString() })]);
    await flushPushes(db);
    const { options, ...note } = sent[0];
    assert.ok(options.TTL > 19 * 60 && options.TTL <= 20 * 60, `30 min from page time, got ${options.TTL}s`);
    assert.equal(options.urgency, "high");
    assert.equal(options.topic, topicFor("26-000001"));
    assert.deepEqual(Object.keys(note).sort(), ["body", "tag", "title", "to", "url"]);
  });

  test("a sent alert the ledger never heard about is recorded, not sent again", async () => {
    await t.device("phone");
    const sent = captureSends();
    let down = true;
    const db = t.client((what) => { if (down && what === "update push_deliveries") throw new Error("database blip"); });
    await pushPending(db, [await t.page(JOB)]);
    await flushPushes(db);
    assert.deepEqual([sent.length, (await row()).status], [1, "pending"]);
    down = false;
    await makeDue(); // the lease lapsing
    await flushPushes(db);
    assert.deepEqual([sent.length, (await row()).status], [1, "sent"]);
  });

  test("more than one claim's worth goes out in one go", async () => {
    const device_id = await t.device("phone");
    const expires_at = new Date(Date.now() + 3_600_000).toISOString();
    for (let n = 0; n < 230; n++) {
      await t.insert("push_deliveries", { device_id, group_key: "g", kind: "new", dedupe_key: `k${n}`, expires_at });
    }
    const sent = captureSends();
    await flushPushes(t.client());
    assert.equal(sent.length, 230);
  });

  test("quiet hours: plain, wrapping midnight, off, and on Sydney time across DST", () => {
    const summer = new Date("2026-12-25T12:30:00Z"); // 23:30 AEDT
    const winter = new Date("2026-07-01T12:30:00Z"); // 22:30 AEST
    assert.equal(sydneyMinutes(summer), 23 * 60 + 30);
    assert.equal(sydneyMinutes(winter), 22 * 60 + 30);
    assert.equal(sydneyMinutes(new Date("2026-12-25T13:00:00Z")), 0);
    const [ten, six] = [22 * 60, 6 * 60];
    assert.equal(inQuietHours(ten, six, summer), true);
    assert.equal(inQuietHours(ten, six, new Date("2026-12-25T18:59:00Z")), true); // 05:59
    assert.equal(inQuietHours(ten, six, new Date("2026-12-25T19:00:00Z")), false); // 06:00
    assert.equal(inQuietHours(six, ten, summer), false);
    assert.equal(inQuietHours(null, null, summer), false);
    assert.equal(inQuietHours(ten, ten, summer), false);
  });

  test("backoff grows and is capped; Retry-After reads both forms", () => {
    assert.ok(backoffMs(1) >= 4_000 && backoffMs(1) <= 6_000);
    assert.ok(backoffMs(3) >= 16_000);
    assert.ok(backoffMs(50) <= 144_000);
    assert.equal(retryAfterMs("120"), 120_000);
    assert.equal(retryAfterMs("Fri, 25 Dec 2026 00:01:00 GMT", Date.parse("2026-12-25T00:00:00Z")), 60_000);
    assert.equal(retryAfterMs(undefined), 0);
    assert.equal(retryAfterMs("soon"), 0);
  });

  test("a row whose moment has passed is never sent, and is closed off", async () => {
    const device_id = await t.device("phone");
    await t.insert("push_deliveries", { device_id, group_key: "g", kind: "new", dedupe_key: "k", expires_at: new Date(Date.now() - 1000).toISOString() });
    const sent = captureSends();
    const queue = new PushQueue(t.client());
    await queue.drain();
    await queue.expire();
    assert.deepEqual([sent.length, (await row()).status], [0, "expired"]);
  });

  test("a claim leases the row and counts the attempt; a sender that dies gives it back when the lease lapses", async () => {
    await t.device("phone");
    const sent = captureSends();
    await pushPending(t.client((what) => { if (what.startsWith("rpc")) throw new Error("not me"); }), [await t.page(JOB)]);
    const claim = async () => (await t.client().rpc("claim_push_deliveries", { p_limit: 10, p_lease_seconds: 60 })).data;
    assert.deepEqual((await claim()).map((r: { attempts: number }) => r.attempts), [1]); // claimed, then never sent
    assert.deepEqual(await claim(), [], "leased");
    await flushPushes(t.client());
    assert.equal(sent.length, 0);
    await makeDue();
    await flushPushes(t.client());
    assert.deepEqual([sent.length, (await row()).attempts], [1, 2]);
  });
}
