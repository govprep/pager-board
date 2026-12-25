import assert from "node:assert/strict";
import { after, test } from "node:test";
import { createHash } from "node:crypto";
import { makeTestDb } from "./pglite";
import { postgrestOver } from "./access-postgrest";
import { useFakeSupabase } from "./access-fake-db";

// One database for the file: PGlite is memory-hungry.
let shared: ReturnType<typeof makeTestDb> | undefined;
const sharedDb = () => (shared ??= makeTestDb());
after(async () => { await (await shared)?.close(); });

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("device sessions against the real schema", async (t) => {
  const db = await sharedDb();
  const pg = postgrestOver(db);
  useFakeSupabase(t, pg.fetch);
  const one = async (sql: string, p: unknown[] = []) => (await db.query<any>(sql, p)).rows[0];
  const session = await import("../app/api/session/route");
  const { POST: enroll } = await import("../app/api/enroll/route");
  const { verifyAccessToken } = await import("../lib/access");

  const member = (await one("insert into members(label,code,max_devices) values('Jane','CODE1234',20) returning id")).id;
  const addDevice = async (token: string, hashed = true) => (await one(
    "insert into member_devices(member_id,device_token,token_hash,last_seen_at) values($1,$2,$3,now()) returning id",
    [member, token, hashed ? sha(token) : null])).id as string;
  const request = (method: string, o: { cookie?: string; body?: unknown; headers?: Record<string, string>; url?: string } = {}) =>
    new Request(o.url ?? "https://board.test/api/session", {
      method,
      headers: { ...(o.cookie ? { cookie: `other=1; bh_device=${o.cookie}` } : {}), ...o.headers },
      body: o.body === undefined ? undefined : JSON.stringify(o.body),
    });
  const post = (o: Parameters<typeof request>[1]) => session.POST(request("POST", o));
  const cookieOf = (r: Response) => r.headers.get("set-cookie")?.match(/bh_device=([^;]*)/)?.[1];

  await t.test("enrolment sets a locked-down cookie, keeps the token out of the body, stores only a hash", async () => {
    const res = await enroll(request("POST", { url: "https://board.test/api/enroll", body: { code: "code-1234", userAgent: "ua" } }));
    assert.equal(res.status, 201);
    const token = cookieOf(res)!;
    const attributes = res.headers.get("set-cookie")!;
    for (const a of [/HttpOnly/i, /Secure/i, /SameSite=strict/i, /Path=\//i, /Max-Age=34560000/i]) assert.match(attributes, a);
    assert.ok(!(await res.text()).includes(token));
    assert.deepEqual(await one("select device_token, token_hash, is_admin from member_devices where token_hash=$1", [sha(token)]),
      { device_token: null, token_hash: sha(token), is_admin: false });
    const again = await post({ cookie: token });
    assert.equal(again.status, 200);
    assert.equal(again.headers.get("set-cookie"), null, "a fresh cookie isn't re-issued on every call");
    const data = await again.json();
    assert.equal(data.label, "Jane");
    assert.equal(data.isAdmin, false);
    assert.ok(await verifyAccessToken(data.accessToken));
  });
  await t.test("the cookie drops Secure on http localhost only", async () => {
    await addDevice("local");
    const at = async (url: string) => (await post({ url, body: { token: "local" } })).headers.get("set-cookie")!;
    assert.doesNotMatch(await at("http://localhost:3000/api/session"), /Secure/i);
    assert.match(await at("http://board.test/api/session"), /Secure/i);
  });
  await t.test("a legacy stored token is upgraded to a cookie that works by itself", async () => {
    const id = await addDevice("legacy");
    const res = await post({ body: { token: "legacy" } });
    assert.equal(res.status, 200);
    assert.equal(cookieOf(res), "legacy");
    assert.equal((await post({ cookie: "legacy" })).status, 200);
    assert.equal((await post({ body: { token: "legacy" } })).status, 200, "and the stored copy still works meanwhile");
    assert.equal((await one("select device_token from member_devices where id=$1", [id])).device_token, "legacy");
  });
  await t.test("a row the old app enrolled after the migration matches on plaintext and is backfilled", async () => {
    const { device_token } = await one("select * from enroll_device('CODE1234',$1,'old app')", ["o".repeat(32)]);
    assert.equal((await one("select token_hash from member_devices where device_token=$1", [device_token])).token_hash, null);
    const both = await Promise.all([post({ body: { token: device_token } }), post({ body: { token: device_token } })]);
    assert.deepEqual(both.map((r) => r.status), [200, 200], "two tabs at once");
    assert.equal((await one("select token_hash from member_devices where device_token=$1", [device_token])).token_hash, sha(device_token));
    assert.equal((await post({ cookie: device_token })).status, 200);
  });
  await t.test("a stored hash is not itself a credential", async () => {
    assert.equal((await post({ cookie: sha("legacy") })).status, 403);
  });
  await t.test("a dead cookie falls back to a good stored token, and the other way round", async () => {
    const dead = await addDevice("dead");
    await db.query("update member_devices set revoked_at=now() where id=$1", [dead]);
    const res = await post({ cookie: "dead", body: { token: "legacy" } });
    assert.equal(res.status, 200);
    assert.equal(cookieOf(res), "legacy");
    assert.equal((await post({ cookie: "legacy", body: { token: "dead" } })).status, 200);
  });
  await t.test("statuses: none 401, unknown or revoked 403 (cookie kept), outage 503", async () => {
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ body: { token: 7 } })).status, 401);
    const unknown = await post({ cookie: "nobody" });
    assert.equal(unknown.status, 403);
    assert.equal(unknown.headers.get("set-cookie"), null);
    pg.state.down = true;
    const down = await post({ cookie: "legacy" });
    pg.state.down = false;
    assert.equal(down.status, 503);
    assert.equal(down.headers.get("set-cookie"), null);
  });
  await t.test("turning a member off and on again needs no new code", async () => {
    await db.query("update members set revoked_at=now() where id=$1", [member]);
    assert.equal((await post({ cookie: "legacy" })).status, 403);
    await db.query("update members set revoked_at=null where id=$1", [member]);
    assert.equal((await post({ cookie: "legacy" })).status, 200);
  });
  await t.test("a cookie not seen for a day is re-issued", async () => {
    const id = await addDevice("sleepy");
    await db.query("update member_devices set last_seen_at = now() - interval '2 days' where id=$1", [id]);
    assert.equal(cookieOf(await post({ cookie: "sleepy" })), "sleepy");
    assert.equal(cookieOf(await post({ cookie: "sleepy" })), undefined);
  });
  await t.test("isAdmin comes from the row", async () => {
    const id = await addDevice("boss");
    await db.query("update member_devices set is_admin=true where id=$1", [id]);
    assert.equal((await (await post({ cookie: "boss" })).json()).isAdmin, true);
  });
  await t.test("sign-out revokes, frees the slot, clears the cookie, ends live tokens, and can be repeated", async () => {
    const id = await addDevice("leaver");
    const { accessToken } = await (await post({ cookie: "leaver" })).json();
    const active = async () => Number((await one("select count(*) n from member_devices where member_id=$1 and revoked_at is null", [member])).n);
    const before = await active();
    pg.state.down = true;
    const failed = await session.DELETE(request("DELETE", { cookie: "leaver" }));
    pg.state.down = false;
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get("set-cookie"), null, "a failed sign-out must not look like it worked");
    for (let i = 0; i < 2; i++) {
      const res = await session.DELETE(request("DELETE", { cookie: "leaver" }));
      assert.equal(res.status, 200);
      assert.equal(cookieOf(res), "");
      assert.match(res.headers.get("set-cookie")!, /Max-Age=0/i);
    }
    assert.equal(await active(), before - 1);
    assert.equal(await verifyAccessToken(accessToken), null);
    assert.equal((await post({ cookie: "leaver" })).status, 403);
    assert.ok((await one("select revoked_at from member_devices where id=$1", [id])).revoked_at);
    await addDevice("cookieless");
    assert.equal((await session.DELETE(request("DELETE", { body: { token: "cookieless" } }))).status, 200);
    assert.equal((await post({ body: { token: "cookieless" } })).status, 403);
  });
  await t.test("another site can't drive any of it", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const headers = { "sec-fetch-site": site };
      assert.equal((await enroll(request("POST", { headers, body: { code: "CODE1234" } }))).status, 403);
      assert.equal((await session.DELETE(request("DELETE", { headers, cookie: "legacy" }))).status, 403);
    }
    assert.equal((await post({ cookie: "legacy", headers: { "sec-fetch-site": "same-origin" } })).status, 200);
  });
});

test("enrolment rate limit", async (t) => {
  const db = await sharedDb();
  const pg = postgrestOver(db);
  useFakeSupabase(t, pg.fetch, { VERCEL: "1" });
  const { POST } = await import("../app/api/enroll/route");
  const { clientAddress, ENROL_PER_IP, ENROL_GLOBAL } = await import("../lib/access-limit");
  await db.exec("delete from members; delete from rate_limits; insert into members(label,code) values('Jane','CODE1234')");
  const guess = (headers: Record<string, string>, code = "WRONG") => POST(new Request("https://board.test/api/enroll", {
    method: "POST", headers, body: JSON.stringify({ code }),
  }));
  const keys = async () => (await db.query<any>("select key, hits from rate_limits order by key")).rows;
  const hits = async (key: string, n: number) => {
    await db.query("insert into rate_limits(key,hits) values($1,$2) on conflict (key) do update set hits=$2, window_start=now()", [key, n]);
  };

  await t.test("a forged x-forwarded-for doesn't buy a fresh allowance", async () => {
    for (const fake of ["1.1.1.1", "2.2.2.2"]) {
      assert.equal((await guess({ "x-forwarded-for": `${fake}, 9.9.9.9`, "x-vercel-forwarded-for": "203.0.113.7" })).status, 403);
    }
    const rows = await keys();
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.map((r) => r.hits), [2, 2]);
    assert.ok(!JSON.stringify(rows).includes("203.0.113.7"), "the raw address is never stored");
  });
  await t.test("over the address limit is a clear 429 that doesn't spend the shared allowance", async () => {
    const ipKey = (await keys()).find((r) => r.key.startsWith("enrol:ip:")).key;
    await hits(ipKey, ENROL_PER_IP);
    const res = await guess({ "x-vercel-forwarded-for": "203.0.113.7" }, "CODE1234");
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "600");
    assert.match((await res.json()).error, /10 minutes/);
    assert.equal((await keys()).find((r) => r.key === "enrol:all").hits, 2);
    assert.equal((await guess({ "x-vercel-forwarded-for": "203.0.113.8" }, "CODE1234")).status, 201);
  });
  await t.test("the global ceiling holds across addresses", async () => {
    await hits("enrol:all", ENROL_GLOBAL);
    assert.equal((await guess({ "x-vercel-forwarded-for": "203.0.113.99" }, "CODE1234")).status, 429);
    await hits("enrol:all", 0);
  });
  await t.test("a broken limiter fails closed, without enrolling", async () => {
    pg.state.failRpc = "check_rate_limit";
    const res = await guess({ "x-vercel-forwarded-for": "203.0.113.50" }, "CODE1234");
    pg.state.failRpc = "";
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("set-cookie"), null);
  });
  await t.test("addresses: IPv6 counts by /64, junk and off-platform headers are ignored", () => {
    const at = (v: string) => clientAddress(new Request("https://x.test", { headers: { "x-vercel-forwarded-for": v } }));
    assert.equal(at("2001:db8:1:2:aaaa::1"), "2001:db8:1:2::/64");
    assert.equal(at("2001:0db8:1:2::9"), "2001:db8:1:2::/64");
    assert.equal(at("2001:db8::9"), "2001:db8:0:0::/64");
    assert.equal(at("::1"), "0:0:0:0::/64");
    assert.equal(at("::ffff:203.0.113.7"), "203.0.113.7");
    assert.equal(at("nonsense"), null);
    delete process.env.VERCEL;
    assert.equal(at("203.0.113.7"), null);
    process.env.VERCEL = "1";
  });
});
