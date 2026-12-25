import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestDb } from "./pglite";

test("overhaul migration", async (t) => {
  const db = await makeTestDb();
  t.after(() => db.close());
  const one = async (sql: string, p: unknown[] = []) => (await db.query<any>(sql, p)).rows[0];
  const hash = (c: string) => c.repeat(64);
  const m = await one("insert into members(label,code,max_devices) values('A','CODE1234',2) returning id");

  await t.test("re-running is harmless", async () => {
    await db.exec(readFileSync(join(import.meta.dirname, "../supabase/migrations/202612250001_overhaul.sql"), "utf8"));
  });
  await t.test("enrolment stores a hash only and enforces the cap", async () => {
    const enrol = (h: string, code = "code-1234") => one("select * from enroll_device_v2($1,$2,'ua')", [code, h]);
    assert.ok((await enrol(hash("a"))).device_id);
    assert.ok((await enrol(hash("b"))).device_id);
    assert.equal((await enrol(hash("c"))).error_code, "device_limit");
    assert.equal((await enrol(hash("d"), "nope")).error_code, "invalid_code");
    const d = await one("select device_token,is_admin from member_devices where token_hash=$1", [hash("a")]);
    assert.deepEqual(d, { device_token: null, is_admin: false });
  });
  const dev = (await one("select id from member_devices where token_hash=$1", [hash("a")])).id;

  await t.test("rate limit blocks past the limit and resets", async () => {
    const hit = async () => (await one("select check_rate_limit('k',2,60) ok")).ok;
    assert.deepEqual([await hit(), await hit(), await hit()], [true, true, false]);
    await db.query("update rate_limits set window_start = now() - interval '2 minutes'");
    assert.equal(await hit(), true);
  });
  await t.test("a new endpoint inherits prefs, digest and follows", async () => {
    await db.query("insert into push_subscriptions(endpoint,p256dh,auth,device_id,alert_all,lgas,fire_digest,prefs_set_at) values('old','x','x',$1,false,'{KIAMA}',true,now())", [dev]);
    await db.query("insert into incident_subscriptions(incident_no,endpoint) values('26-1','old')");
    await db.query("insert into push_subscriptions(endpoint,p256dh,auth,device_id) values('new','x','x',$1)", [dev]);
    assert.equal((await one("select adopt_push_endpoint($1,'new') n", [dev])).n, 1);
    assert.deepEqual(await one("select endpoint,alert_all,lgas,fire_digest from push_subscriptions where device_id=$1", [dev]),
      { endpoint: "new", alert_all: false, lgas: ["KIAMA"], fire_digest: true });
    assert.equal((await one("select endpoint from incident_subscriptions")).endpoint, "new");
  });
  await t.test("seeding marks only devices that were really alerted", async () => {
    await db.query("insert into incidents(id,incident_no,pushed_at) values('26-1-A','26-1',now()),('26-2-A','26-2',now())");
    await db.query("select seed_push_deliveries()"); await db.query("select seed_push_deliveries()");
    assert.deepEqual((await db.query<any>("select dedupe_key,status from push_deliveries")).rows, [{ dedupe_key: "new:26-1", status: "sent" }]);
  });
  await t.test("claiming leases a row once and skips expired ones", async () => {
    await db.query("insert into push_deliveries(device_id,group_key,kind,dedupe_key,expires_at) values($1,'g','new','live',now()+interval '1 hour'),($1,'g','new','dead',now()-interval '1 hour')", [dev]);
    const claim = async () => (await db.query<any>("select dedupe_key,attempts from claim_push_deliveries(10)")).rows;
    assert.deepEqual(await claim(), [{ dedupe_key: "live", attempts: 1 }]);
    assert.deepEqual(await claim(), []);
  });
  await t.test("members cannot reach any of it", async () => {
    for (const sql of ["select * from push_deliveries", "select * from feeder_health", "select * from rate_limits", "select seed_push_deliveries()"]) {
      await db.exec("set role authenticated");
      await assert.rejects(db.query(sql), /permission denied/, sql);
      await db.exec("reset role");
    }
  });
});
