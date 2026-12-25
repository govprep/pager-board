// Real SQL over PGlite. Needs more memory than the production host can spare:
// run it in CI. The same behaviour is covered against a fake in feeder/ and lib/.
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { makeTestDb } from "./pglite";
import { supabaseOver } from "./health-testdb";
import { createHealth } from "../feeder/health";
import { makeOutageWatcher } from "../feeder/health-alerts";
import { makeHealthHandler } from "../lib/health-handler";
import { loadPushCounts } from "../lib/health-push";
import type { HealthRow } from "../lib/health-status";

const MIN = 60_000, H = 60 * MIN;
const NOW = Date.now();
const ago = (ms: number, now = NOW) => new Date(now - ms).toISOString();

// One database for the file: each PGlite costs a lot of memory on this host.
let shared: ReturnType<typeof makeTestDb> | null = null;
after(async () => (await shared)?.close());

async function setup() {
  const pg = await (shared ??= makeTestDb());
  await pg.exec("truncate members, member_devices, push_subscriptions, push_deliveries, feeder_health cascade");
  const id = async (sql: string, p: unknown[] = []) => (await pg.query<any>(sql, p)).rows[0].id as string;
  const member = await id("insert into members(label,code) values('A','A1') returning id");
  const gone = await id("insert into members(label,code,revoked_at) values('B','B1',now()) returning id");
  const device = async (m: string, admin: boolean, sub: boolean, revoked = false) => {
    const d = await id("insert into member_devices(member_id,is_admin,revoked_at) values($1,$2,$3) returning id", [m, admin, revoked ? new Date() : null]);
    if (sub) await pg.query("insert into push_subscriptions(endpoint,p256dh,auth,device_id) values($1,'x','x',$2)", [`https://push/${d}`, d]);
    return d;
  };
  const admin = await device(member, true, true);
  await device(member, false, true);
  await device(member, true, false);
  await device(member, true, true, true);
  await device(gone, true, true);
  const sent = async () => (await pg.query<any>("select * from push_deliveries where kind='broadcast' order by id")).rows;
  return { pg, db: supabaseOver(pg), admin, sent };
}

const rows = (now: number, okAgo: number | null, upFor = 5 * H, over: Partial<HealthRow> = {}): HealthRow[] => [
  { source: "_feeder", last_ok_at: ago(0, now), last_message_at: null, last_error: null, last_error_at: null, detail: { startedAt: ago(upFor, now) }, updated_at: ago(0, now) },
  { source: "forcequit", last_ok_at: okAgo === null ? null : ago(okAgo, now), last_message_at: okAgo === null ? null : ago(okAgo, now), last_error: "getaddrinfo ENOTFOUND x", last_error_at: ago(1000, now), detail: {}, updated_at: ago(0, now), ...over },
];

test("a long outage reaches only admins' live devices, once a day", async () => {
  const { db, admin, sent, pg } = await setup();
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
  await pg.query("update push_deliveries set created_at = created_at - interval '1 minute'");
  await restarted.check();
  assert.equal((await sent()).length, 2, "still down a day later: one reminder");
});

test("no warning for: short outage, fresh start, never worked, switched off, a week gone", async () => {
  const { db, sent } = await setup();
  for (const r of [
    rows(NOW, 1 * H), rows(NOW, 3 * H, 10 * MIN), rows(NOW, null), rows(NOW, 8 * 24 * H),
    rows(NOW, 3 * H, 5 * H, { detail: { off: "no proxy" } }),
  ]) {
    const w = makeOutageWatcher({ db, rows: () => r, now: () => NOW });
    await w.check(); await w.check();
  }
  assert.equal((await sent()).length, 0);
});

test("push counts come from real sends and failures warn", async () => {
  const { pg, db, admin, sent } = await setup();
  const add = (key: string, kind: string, status: string, created: string, sentAt: string | null, attempts: number, expires = "1 hour") =>
    pg.query(`insert into push_deliveries(device_id,group_key,kind,dedupe_key,status,created_at,sent_at,attempts,expires_at)
      values($1,'g',$2,$3,$4,now()-$5::interval,now()-$6::interval,$7,now()+$8::interval)`, [admin, kind, key, status, created, sentAt, attempts, expires]);
  await add("a", "new", "sent", "10 minutes", "9 minutes 58 seconds", 1);
  await add("b", "new", "sent", "10 minutes", "9 minutes 56 seconds", 1);
  await add("c", "update", "sent", "10 minutes", "9 minutes 50 seconds", 1);
  await add("t", "test", "sent", "10 minutes", "1 minute", 1);           // counted, not in the median
  await add("seed", "new", "sent", "1 minute", "5 hours", 0);            // seed_push_deliveries, never sent
  await add("old", "new", "sent", "30 hours", "30 hours", 1);
  await add("f1", "new", "failed", "20 minutes", null, 5);
  await add("f2", "new", "failed", "20 minutes", null, 5);
  await add("x", "new", "expired", "50 minutes", null, 5, "-20 minutes");
  await add("late", "new", "pending", "50 minutes", null, 5, "-20 minutes"); // nobody marked it
  await add("p", "new", "pending", "15 minutes", null, 1);
  const c = await loadPushCounts(db, Date.now(), 24 * H);
  assert.deepEqual({ ...c, oldestPendingSeconds: null }, { sent: 4, failed: 2, expired: 2, pending: 1, oldestPendingSeconds: null, medianLatencySeconds: 4 });
  assert.ok(Math.abs(c.oldestPendingSeconds! - 900) < 10);

  const w = makeOutageWatcher({ db, rows: () => rows(Date.now(), 0, 5 * H, { last_error: null, last_error_at: null }), now: Date.now });
  await w.check(); await w.check();
  const b = await sent();
  assert.equal(b.length, 1);
  assert.match(b[0].dedupe_key, /^broadcast:health-push:/);
});

test("buffer is saved, survives a restart and never loses history", async () => {
  const { pg, db } = await setup();
  const T0 = Date.parse("2026-12-25T00:00:00Z");
  const iso = (ms: number) => new Date(ms).toISOString();
  let clock = T0;
  const first = createHealth(() => clock);
  first.recordMessage("pocsag", 2);
  first.recordError("forcequit", new Error("getaddrinfo ENOTFOUND x"));
  await first.flush(db, ["pocsag", "forcequit", "telegram"]);

  const read = async (s: string) => (await pg.query<any>("select * from feeder_health where source=$1", [s])).rows[0];
  assert.equal((await read("pocsag")).last_message_at.toISOString(), iso(T0));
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
  assert.equal(p.last_ok_at.toISOString(), iso(T0));
  assert.equal(p.last_error, "disconnected");
  assert.match((await read("telegram")).detail.off, /no longer/i, "a removed source must not alarm forever");
});

test("the handler reads real tables", async () => {
  const { pg, db } = await setup();
  await pg.query("insert into feeder_health(source,last_ok_at,detail) values('_feeder',now(),$1),('pocsag',now(),'{}')", [JSON.stringify({ startedAt: new Date().toISOString() })]);
  const res = await makeHealthHandler(async () => "device", db)(new Request("http://localhost/api/health"));
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.feeder.stale, false);
  assert.equal(body.sources[0].source, "pocsag");
});
