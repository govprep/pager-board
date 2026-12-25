import test from "node:test";
import assert from "node:assert/strict";
import { fakeDb } from "../test/health-fakedb";
import { makeOutageWatcher } from "./health-alerts";
import type { HealthRow } from "../lib/health-status";

const MIN = 60_000, H = 60 * MIN;
const NOW = Date.now();
const ago = (ms: number, now = NOW) => new Date(now - ms).toISOString();

function setup() {
  const { db, tables } = fakeDb();
  tables.members.push({ id: "m", revoked_at: null }, { id: "gone", revoked_at: ago(0) });
  const device = (id: string, member_id: string, is_admin: boolean, sub: boolean, revoked = false) => {
    tables.member_devices.push({ id, member_id, is_admin, revoked_at: revoked ? ago(0) : null });
    if (sub) tables.push_subscriptions.push({ endpoint: id, device_id: id });
    return id;
  };
  const admin = device("admin", "m", true, true);
  device("member", "m", false, true);
  device("no-alerts", "m", true, false);
  device("revoked", "m", true, true, true);
  device("member-gone", "gone", true, true);
  return { db, tables, admin, sent: async () => tables.push_deliveries.filter((r) => r.kind === "broadcast") };
}

const rows = (now: number, okAgo: number | null, upFor = 5 * H, over: Partial<HealthRow> = {}): HealthRow[] => [
  { source: "_feeder", last_ok_at: ago(0, now), last_message_at: null, last_error: null, last_error_at: null, detail: { startedAt: ago(upFor, now) }, updated_at: ago(0, now) },
  { source: "forcequit", last_ok_at: okAgo === null ? null : ago(okAgo, now), last_message_at: okAgo === null ? null : ago(okAgo, now), last_error: "getaddrinfo ENOTFOUND x", last_error_at: ago(1000, now), detail: {}, updated_at: ago(0, now), ...over },
];

test("a long outage reaches only admins' live devices, once a day", async () => {
  const { db, admin, sent } = setup();
  let now = NOW;
  let okAgo = 3 * H;
  const w = makeOutageWatcher({ db, rows: () => rows(now, okAgo), now: () => now });
  await w.check();
  assert.equal((await sent()).length, 0, "one look is not enough");
  await w.check();
  await w.check();
  const got = await sent();
  assert.equal(got.length, 1);
  assert.equal(got[0].device_id, admin);
  assert.match(got[0].dedupe_key, /^broadcast:health-forcequit:\d{4}-\d\d-\d\d$/);
  assert.equal(got[0].status, "pending");
  assert.equal(got[0].group_key, "broadcast:health-forcequit");
  assert.deepEqual(Object.keys(got[0].payload).sort(), ["body", "tag", "title", "url"]);
  assert.match(got[0].payload.url, /\/admin$/);
  assert.match(got[0].payload.body, /DNS/);

  // Midnight changes the date in the key, but must not buzz anyone again.
  now += 13 * H; okAgo += 13 * H;
  const restarted = makeOutageWatcher({ db, rows: () => rows(now, okAgo), now: () => now });
  await restarted.check(); await restarted.check();
  assert.equal((await sent()).length, 1);
  now += 12 * H; okAgo += 12 * H;
  await restarted.check();
  assert.equal((await sent()).length, 2, "still down a day later: one reminder");
});

test("no warning for: short outage, fresh start, never worked, switched off, a week gone", async () => {
  const { db, sent } = setup();
  for (const r of [
    rows(NOW, 1 * H), rows(NOW, 3 * H, 10 * MIN), rows(NOW, null), rows(NOW, 8 * 24 * H),
    rows(NOW, 3 * H, 5 * H, { detail: { off: "no proxy" } }),
  ]) {
    const w = makeOutageWatcher({ db, rows: () => r, now: () => NOW });
    await w.check(); await w.check();
  }
  assert.equal((await sent()).length, 0);
});

test("failing alerts warn, a single bad phone does not", async () => {
  const { db, tables, sent } = setup();
  const fine = () => rows(NOW, 0, 5 * H, { last_error: null, last_error_at: null });
  const fail = (n: number) => { for (let i = 0; i < n; i++) tables.push_deliveries.push({ kind: "new", status: "failed", attempts: 5, created_at: ago(20 * MIN), expires_at: ago(-H) }); };
  const w = makeOutageWatcher({ db, rows: fine, now: () => NOW });
  fail(1);
  await w.check(); await w.check();
  assert.equal((await sent()).length, 0);
  fail(4);
  await w.check(); await w.check(); await w.check();
  assert.equal((await sent()).length, 1);
  assert.match(String((await sent())[0].dedupe_key), /^broadcast:health-push:/);
});

test("a database that is down is logged, not thrown", async () => {
  const w = makeOutageWatcher({ db: { from() { throw new Error("down"); } } as never, rows: () => rows(NOW, 3 * H), now: () => NOW });
  await w.check(); await w.check();
});
