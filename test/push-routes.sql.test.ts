// The push API against the real schema: route handlers as shipped, Postgres in
// process, no network. PGlite needs more memory than the shared host allows, so
// this runs in CI; push-routes.test.ts covers the handlers without a database.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { makeTestDb } from "./pglite";
import { fakeSupabase } from "./push-fake-supabase";

test("push HTTP API", async (t) => {
  const env = {
    NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:1",
    SUPABASE_SERVICE_ROLE_KEY: "local-test-service-key",
    SUPABASE_JWT_SECRET: "local-only-test-secret-32-characters-minimum",
  };
  const saved = Object.keys(env).map((k) => [k, process.env[k]] as const);
  Object.assign(process.env, env);
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error("no network in tests"); };
  const db = await makeTestDb();
  t.after(async () => {
    globalThis.fetch = realFetch;
    for (const [k, v] of saved) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    await db.close();
  });
  const { supabase } = await import("../lib/supabase");
  Object.assign(supabase, fakeSupabase(db));
  const { mintAccessToken } = await import("../lib/access");
  const routes = {
    subscribe: await import("../app/api/push/subscribe/route"),
    prefs: await import("../app/api/push/prefs/route"),
    test: await import("../app/api/push/test/route"),
    status: await import("../app/api/push/status/route"),
    follow: await import("../app/api/push/follow/route"),
  } as Record<string, any>;

  const one = async (sql: string, p: unknown[] = []) => (await db.query<any>(sql, p)).rows[0];
  const member = (await one("insert into members(label,code,max_devices) values('A','CODE1234',9) returning id")).id;
  const device = async (hash: string | null, token: string | null) => {
    const { id } = await one("insert into member_devices(member_id,token_hash,device_token) values($1,$2,$3) returning id", [member, hash, token]);
    return { id, jwt: await mintAccessToken(id) };
  };
  const A = await device("a".repeat(64), null);
  const B = await device(null, "plain-token");

  const endpoint = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}`;
  const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
  const keys = { p256dh, auth: Buffer.alloc(16, 1).toString("base64url") };
  const call = async (who: { jwt: string } | null, route: string, method: string, body?: unknown, qs = "") => {
    const res = await routes[route][method](new Request(`http://localhost/api/push/${route}${qs}`, {
      method, headers: who ? { Authorization: `Bearer ${who.jwt}` } : {},
      body: body === undefined ? undefined : JSON.stringify(body),
    }));
    return { status: res.status, headers: res.headers, body: await res.json() };
  };
  const subscribe = (who: { jwt: string }, n: string, extra = {}) =>
    call(who, "subscribe", "POST", { endpoint: endpoint(n), keys, ...extra });
  const narrowed = { alertAll: false, lgas: ["KIAMA"], stations: ["428"], fireDigest: true, quietStart: 1320, quietEnd: 360 };

  await t.test("every route needs a session", async () => {
    for (const [route, method] of [["subscribe", "POST"], ["subscribe", "DELETE"], ["prefs", "GET"], ["prefs", "PUT"], ["test", "POST"], ["status", "GET"]]) {
      assert.equal((await call(null, route, method, method === "GET" ? undefined : {})).status, 401, `${method} ${route}`);
    }
  });

  await t.test("device_key comes from token_hash, or the hashed token when there is none", async () => {
    assert.equal((await subscribe(A, "a1")).status, 201);
    assert.equal((await subscribe(B, "b1")).status, 201);
    assert.equal((await one("select device_key from push_subscriptions where endpoint=$1", [endpoint("a1")])).device_key, "a".repeat(64));
    assert.equal((await one("select device_key from push_subscriptions where endpoint=$1", [endpoint("b1")])).device_key,
      createHash("sha256").update("plain-token").digest("hex"));
  });

  await t.test("prefs round-trip quiet hours, and an older client's save leaves them alone", async () => {
    assert.equal((await call(A, "prefs", "PUT", { endpoint: endpoint("a1"), ...narrowed })).status, 200);
    const read = async () => (await call(A, "prefs", "GET", undefined, `?endpoint=${encodeURIComponent(endpoint("a1"))}`)).body;
    assert.deepEqual(await read(), { prefs: narrowed, chosen: true });
    const { quietStart, quietEnd, ...old } = narrowed;
    await call(A, "prefs", "PUT", { endpoint: endpoint("a1"), ...old });
    assert.equal((await read()).prefs.quietStart, quietStart);
    // Rejected rather than quietly read as "off".
    for (const bad of [{ quietStart: 5, quietEnd: null }, { quietStart: 5 }, { quietStart: 9, quietEnd: 9 }, { quietStart: "22:00", quietEnd: 5 }]) {
      assert.equal((await call(A, "prefs", "PUT", { endpoint: endpoint("a1"), ...old, ...bad })).status, 422);
    }
    assert.equal((await read()).prefs.quietEnd, quietEnd);
  });

  await t.test("a changed endpoint keeps prefs, digest, quiet hours and follows", async () => {
    await call(A, "follow", "POST", { incidentNo: "26-1", endpoint: endpoint("a1") });
    const res = await subscribe(A, "a2");
    assert.deepEqual([res.status, res.body.superseded], [201, 1]);
    const rows = (await db.query<any>("select endpoint,alert_all,lgas,stations,fire_digest,quiet_start,quiet_end from push_subscriptions where device_id=$1", [A.id])).rows;
    assert.deepEqual(rows, [{ endpoint: endpoint("a2"), alert_all: false, lgas: ["KIAMA"], stations: ["428"], fire_digest: true, quiet_start: 1320, quiet_end: 360 }]);
    assert.equal((await one("select endpoint from incident_subscriptions")).endpoint, endpoint("a2"));
  });

  await t.test("another device's endpoint cannot be claimed, read or removed", async () => {
    assert.equal((await subscribe(B, "a2")).status, 409);
    assert.equal((await call(B, "prefs", "GET", undefined, `?endpoint=${encodeURIComponent(endpoint("a2"))}`)).status, 404);
    assert.equal((await call(B, "subscribe", "DELETE", { endpoint: endpoint("a2") })).status, 404);
    assert.equal((await one("select device_id from push_subscriptions where endpoint=$1", [endpoint("a2")])).device_id, A.id);
  });

  await t.test("an endpoint the feeder pruned as dead is refused, and settings come back with its replacement", async () => {
    await db.query("delete from push_subscriptions where device_id=$1", [A.id]);
    assert.equal((await subscribe(A, "a2", { known: true, prefs: narrowed })).status, 410);
    assert.equal((await one("select count(*)::int n from push_subscriptions where device_id=$1", [A.id])).n, 0);
    assert.equal((await subscribe(A, "a3", { prefs: narrowed })).status, 201);
    const row = await one("select alert_all,lgas,quiet_start,prefs_set_at from push_subscriptions where device_id=$1", [A.id]);
    assert.deepEqual([row.alert_all, row.lgas, row.quiet_start, !!row.prefs_set_at], [false, ["KIAMA"], 1320, true]);
    // A stale phone copy never overrides what the server holds.
    await subscribe(A, "a3", { known: true, prefs: { ...narrowed, lgas: ["BEGA"] } });
    assert.deepEqual((await one("select lgas from push_subscriptions where device_id=$1", [A.id])).lgas, ["KIAMA"]);
  });

  let testId = 0;
  await t.test("a test alert is queued for the feeder and shows in status", async () => {
    const res = await call(A, "test", "POST");
    assert.equal(res.status, 201);
    testId = res.body.id;
    const row = await one("select kind,status,dedupe_key,payload,device_id,expires_at > now() + interval '4 minutes' soon, expires_at < now() + interval '6 minutes' brief from push_deliveries where id=$1", [testId]);
    assert.equal(row.kind, "test");
    assert.equal(row.status, "pending");
    assert.match(row.dedupe_key, /^test:[0-9a-f-]{36}$/);
    assert.equal(row.payload.tag, row.dedupe_key);
    assert.deepEqual([row.payload.url, row.device_id, row.soon, row.brief], ["/", A.id, true, true]);

    await db.query("update push_deliveries set status='sent', sent_at=now() where id=$1", [testId]);
    await db.query("update push_subscriptions set last_success_at=now(), last_error='410' where device_id=$1", [A.id]);
    // Rows seeded from the old feeder carry no payload and would bury the real list.
    await db.query("insert into push_deliveries(device_id,group_key,kind,dedupe_key,status,expires_at) select $1,'x'||g,'new','new:x'||g,'sent',now() from generate_series(1,20) g", [A.id]);
    const { body } = await call(A, "status", "GET");
    assert.ok(body.lastSuccessAt);
    assert.equal(body.lastFailureAt, null);
    assert.equal(body.lastError, "410");
    assert.deepEqual(body.recent.map((r: any) => [r.id, r.kind, r.title, r.status, !!r.sentAt]), [[testId, "test", "Test alert", "sent", true]]);
  });

  await t.test("status is only ever this device's", async () => {
    assert.deepEqual((await call(B, "status", "GET")).body, { lastSuccessAt: null, lastFailureAt: null, lastError: null, recent: [] });
  });

  await t.test("test alerts are limited to 5 per 10 minutes, per device", async () => {
    for (let i = 0; i < 4; i++) assert.equal((await call(A, "test", "POST")).status, 201);
    const limited = await call(A, "test", "POST");
    assert.equal(limited.status, 429);
    assert.ok(limited.headers.get("retry-after"));
    assert.equal((await call(B, "test", "POST")).status, 201);
  });

  await t.test("alerts off removes the device's registration; a worker renewal can't undo it", async () => {
    assert.equal((await call(A, "subscribe", "DELETE", { endpoint: endpoint("a3") })).status, 200);
    assert.equal((await one("select count(*)::int n from push_subscriptions where device_id=$1", [A.id])).n, 0);
    assert.equal((await subscribe(A, "a4", { renew: true })).status, 410);
    assert.equal((await call(A, "test", "POST")).status, 409);
    assert.equal((await subscribe(B, "b2", { renew: true })).status, 201);
  });
});
