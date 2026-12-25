// The push route handlers over an in-memory stand-in for supabase-js: requests
// in, writes and responses out. What the SQL functions themselves do is proved
// in push-routes.sql.test.ts.
import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SERVICE_ROLE_KEY = "local-test-service-key";
process.env.SUPABASE_JWT_SECRET = "local-only-test-secret-32-characters-minimum";
globalThis.fetch = async () => { throw new Error("no network in tests"); };

type Row = Record<string, any>;
let tables: Record<string, Row[]>;
let rpcs: { fn: string; args: Row }[];
let rpcResult: Record<string, { data?: unknown; error?: unknown }>;
let insertError: Row | null;

function from(name: string) {
  const rows = (tables[name] ??= []);
  const filters: ((r: Row) => boolean)[] = [];
  let act = (hit: Row[]) => hit;
  let max = Infinity;
  const exec = () => insertError && act.name === "insert"
    ? { data: null, error: insertError }
    : { data: act(rows.filter((r) => filters.every((f) => f(r)))).slice(0, max), error: null };
  const q: any = {
    select: () => q, order: () => q,
    limit: (n: number) => { max = n; return q; },
    // Dotted filters are on joined tables; only the session check uses them.
    eq: (c: string, v: unknown) => { filters.push((r) => c.includes(".") || r[c] === v); return q; },
    is: (c: string, v: null) => { filters.push((r) => c.includes(".") || (r[c] ?? null) === v); return q; },
    not: () => { filters.push((r) => r.payload?.title != null); return q; },
    insert: (v: Row) => { act = function insert() { const row = { id: rows.length + 1, ...v }; rows.push(row); return [row]; }; return q; },
    update: (v: Row) => { act = (hit) => { hit.forEach((r) => Object.assign(r, v)); return hit; }; return q; },
    delete: () => { act = (hit) => { tables[name] = rows.filter((r) => !hit.includes(r)); return hit; }; return q; },
    maybeSingle: async () => { const r = exec(); return { data: r.data?.[0] ?? null, error: r.error }; },
    single: async () => { const r = exec(); return { data: r.data?.[0] ?? null, error: r.error }; },
    then: (ok: any, bad: any) => Promise.resolve(exec()).then(ok, bad),
  };
  return q;
}

const endpoint = (n: string) => `https://fcm.googleapis.com/fcm/send/${n}`;
const keys = {
  p256dh: Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url"),
  auth: Buffer.alloc(16, 1).toString("base64url"),
};
const narrowed = { alertAll: false, lgas: ["KIAMA"], stations: ["428"], fireDigest: true, quietStart: 1320, quietEnd: 360 };
const tokens: Record<string, string> = {};
let routes: Record<string, any>;

beforeEach(async () => {
  tables = {
    member_devices: [
      { id: "A", token_hash: "a".repeat(64), device_token: null, revoked_at: null },
      { id: "B", token_hash: null, device_token: "plain", revoked_at: null },
    ],
    push_subscriptions: [], push_deliveries: [],
  };
  rpcs = []; insertError = null;
  rpcResult = { adopt_push_endpoint: { data: 0 }, check_rate_limit: { data: true } };
  const { supabase } = await import("../lib/supabase");
  Object.assign(supabase, {
    from,
    rpc: async (fn: string, args: Row) => { rpcs.push({ fn, args }); return { data: null, error: null, ...rpcResult[fn] }; },
  });
  const { mintAccessToken } = await import("../lib/access");
  for (const id of ["A", "B"]) tokens[id] ??= await mintAccessToken(id);
  routes ??= {
    subscribe: await import("../app/api/push/subscribe/route"),
    prefs: await import("../app/api/push/prefs/route"),
    test: await import("../app/api/push/test/route"),
    status: await import("../app/api/push/status/route"),
  };
});

async function call(who: "A" | "B" | null, route: string, method: string, body?: unknown, qs = "") {
  const res = await routes[route][method](new Request(`http://localhost/api/push/${route}${qs}`, {
    method, headers: who ? { Authorization: `Bearer ${tokens[who]}` } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
  }));
  return { status: res.status as number, headers: res.headers as Headers, body: await res.json() };
}
const subscribe = (who: "A" | "B", n: string, extra = {}) => call(who, "subscribe", "POST", { endpoint: endpoint(n), keys, ...extra });
const subs = () => tables.push_subscriptions;

test("every route needs a session", async () => {
  for (const [route, method] of [["subscribe", "POST"], ["subscribe", "DELETE"], ["prefs", "GET"], ["prefs", "PUT"], ["test", "POST"], ["status", "GET"]]) {
    assert.equal((await call(null, route, method, method === "GET" ? undefined : {})).status, 401, `${method} ${route}`);
  }
});

test("subscribe saves, then adopts, keyed by token_hash or the hashed token", async () => {
  assert.equal((await subscribe("A", "a1")).status, 201);
  assert.equal((await subscribe("B", "b1")).status, 201);
  assert.deepEqual(subs().map((s) => s.device_key), ["a".repeat(64), createHash("sha256").update("plain").digest("hex")]);
  assert.deepEqual(rpcs[0], { fn: "adopt_push_endpoint", args: { p_device_id: "A", p_endpoint: endpoint("a1") } });
});

test("subscribe refuses bad input, another device's endpoint and a lost race", async () => {
  assert.equal((await call("A", "subscribe", "POST", { endpoint: "https://evil.example/x", keys })).status, 422);
  await subscribe("A", "a1");
  assert.equal((await subscribe("B", "a1")).status, 409);
  assert.equal(subs()[0].device_id, "A");
  insertError = { code: "23505", message: "duplicate" };
  assert.equal((await subscribe("B", "b1")).status, 409);
});

test("a failed adoption is an error, and the retry completes it", async () => {
  rpcResult.adopt_push_endpoint = { error: { message: "down" } };
  assert.equal((await subscribe("A", "a1")).status, 500);
  rpcResult.adopt_push_endpoint = { data: 1 };
  const { body } = await subscribe("A", "a1");
  assert.deepEqual([body.ok, body.superseded], [true, 1]);
  assert.equal(subs().length, 1);
});

test("a pruned endpoint is refused; its replacement gets the phone's settings back, once", async () => {
  assert.equal((await subscribe("A", "dead", { known: true })).status, 410);
  assert.equal(subs().length, 0);
  await subscribe("A", "a2", { prefs: narrowed });
  assert.deepEqual([subs()[0].alert_all, subs()[0].lgas, subs()[0].quiet_start], [false, ["KIAMA"], 1320]);
  await subscribe("A", "a2", { known: true, prefs: { ...narrowed, lgas: ["BEGA"] } });
  assert.deepEqual(subs()[0].lgas, ["KIAMA"]);
});

test("subscribe says what areas the device is on, and whether it chose them", async () => {
  await subscribe("A", "a1");
  Object.assign(subs()[0], { alert_all: true, lgas: [], stations: [], fire_digest: false, quiet_start: null, quiet_end: null, prefs_set_at: null });
  assert.deepEqual((await subscribe("A", "a1", { known: true })).body.chosen, false);
  await call("A", "prefs", "PUT", { endpoint: endpoint("a1"), ...narrowed });
  const { body } = await subscribe("A", "a1", { known: true });
  assert.deepEqual([body.prefs, body.chosen], [narrowed, true]);
  // Settings handed back by the phone itself count as chosen as well.
  tables.push_subscriptions = [];
  const restored = (await subscribe("A", "a2", { prefs: narrowed })).body;
  assert.deepEqual([restored.prefs, restored.chosen], [narrowed, true]);
});

test("a service worker renewal can't turn alerts back on", async () => {
  assert.equal((await subscribe("A", "a1", { renew: true })).status, 410);
  await subscribe("A", "a1");
  assert.equal((await subscribe("A", "a2", { renew: true })).status, 201);
});

test("prefs: quiet hours are saved, validated, and left alone by an older client", async () => {
  await subscribe("A", "a1");
  const put = (body: Row) => call("A", "prefs", "PUT", { endpoint: endpoint("a1"), ...body });
  const get = async () => (await call("A", "prefs", "GET", undefined, `?endpoint=${encodeURIComponent(endpoint("a1"))}`)).body;
  assert.equal((await put(narrowed)).status, 200);
  assert.deepEqual(await get(), { prefs: narrowed, chosen: true });
  const { quietStart: _s, quietEnd: _e, ...old } = narrowed;
  await put(old);
  assert.equal((await get()).prefs.quietStart, 1320);
  for (const bad of [{ quietStart: 5, quietEnd: null }, { quietStart: 5 }, { quietStart: 9, quietEnd: 9 }, { quietStart: "22:00", quietEnd: 5 }]) {
    assert.equal((await put({ ...old, ...bad })).status, 422);
  }
  await put({ ...old, quietStart: null, quietEnd: null });
  assert.equal((await get()).prefs.quietStart, null);
  assert.equal((await call("B", "prefs", "PUT", { endpoint: endpoint("a1"), ...narrowed })).status, 404);
});

test("test alerts are queued, limited, and need alerts on", async () => {
  assert.equal((await call("A", "test", "POST")).status, 409);
  await subscribe("A", "a1");
  const res = await call("A", "test", "POST");
  const row = tables.push_deliveries[0];
  assert.deepEqual([res.status, res.body.id], [201, row.id]);
  assert.match(row.dedupe_key, /^test:[0-9a-f-]{36}$/);
  assert.deepEqual([row.device_id, row.kind, row.payload.tag, row.payload.url], ["A", "test", row.dedupe_key, "/"]);
  assert.ok(Math.abs(Date.parse(row.expires_at) - Date.now() - 300_000) < 5000);
  assert.deepEqual(rpcs.at(-1)!.args, { p_key: "push-test:A", p_limit: 5, p_window_seconds: 600 });
  rpcResult.check_rate_limit = { data: false };
  const limited = await call("A", "test", "POST");
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  assert.equal(tables.push_deliveries.length, 1);
});

test("status is this device's own, without the rows seeded from the old feeder", async () => {
  await subscribe("A", "a1");
  Object.assign(subs()[0], { last_success_at: "2026-12-25T01:00:00Z", last_error: "410" });
  tables.push_deliveries = [
    { id: 1, device_id: "A", kind: "new", payload: {}, status: "sent" },
    { id: 2, device_id: "A", kind: "new", payload: { title: "Grass fire" }, status: "failed", last_error: "410", created_at: "c", sent_at: "s" },
  ];
  assert.deepEqual((await call("A", "status", "GET")).body, {
    lastSuccessAt: "2026-12-25T01:00:00Z", lastFailureAt: null, lastError: "410",
    recent: [{ id: 2, kind: "new", title: "Grass fire", status: "failed", lastError: "410", createdAt: "c", sentAt: "s" }],
  });
  assert.deepEqual((await call("B", "status", "GET")).body, { lastSuccessAt: null, lastFailureAt: null, lastError: null, recent: [] });
});

test("alerts off clears every row the device holds, and only its own", async () => {
  await subscribe("A", "a1"); await subscribe("A", "a2"); await subscribe("B", "b1");
  assert.equal((await call("B", "subscribe", "DELETE", { endpoint: endpoint("a1") })).status, 404);
  assert.equal((await call("A", "subscribe", "DELETE", { endpoint: endpoint("a1") })).status, 200);
  assert.deepEqual(subs().map((s) => s.device_id), ["B"]);
});
