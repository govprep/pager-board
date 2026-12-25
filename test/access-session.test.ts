import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { fakeDb, useFakeSupabase } from "./access-fake-db";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const cookieOf = (r: Response) => r.headers.get("set-cookie")?.match(/bh_device=([^;]*)/)?.[1];

test("device sessions", async (t) => {
  const db = fakeDb();
  useFakeSupabase(t, db.fetch);
  const session = await import("../app/api/session/route");
  const { verifyAccessToken } = await import("../lib/access");
  const member = { id: "m1", label: "Jane", revoked_at: null as string | null };
  db.tables.members.push(member);
  const device = (token: string, hashed = true) => {
    const row = { id: `d-${token}`, member_id: "m1", device_token: token, token_hash: hashed ? sha(token) : null as string | null,
      last_seen_at: new Date().toISOString(), revoked_at: null as string | null, is_admin: false };
    db.tables.member_devices.push(row);
    return row;
  };
  const request = (method: string, o: { cookie?: string; body?: unknown; site?: string }) => new Request("https://board.test/api/session", {
    method,
    headers: { ...(o.cookie ? { cookie: `other=1; bh_device=${o.cookie}` } : {}), ...(o.site ? { "sec-fetch-site": o.site } : {}) },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const post = (o: { cookie?: string; body?: unknown; site?: string }) => session.POST(request("POST", o));

  await t.test("a legacy stored token is upgraded to a cookie that works by itself", async () => {
    device("legacy");
    const res = await post({ body: { token: "legacy" } });
    assert.equal(res.status, 200);
    assert.equal(cookieOf(res), "legacy");
    for (const a of [/HttpOnly/i, /Secure/i, /SameSite=strict/i, /Path=\//i, /Max-Age=34560000/i]) assert.match(res.headers.get("set-cookie")!, a);
    const cookieOnly = await post({ cookie: "legacy" });
    const data = await cookieOnly.json();
    assert.deepEqual([cookieOnly.status, data.label, data.isAdmin], [200, "Jane", false]);
    assert.equal(await verifyAccessToken(data.accessToken), "d-legacy");
    assert.equal(cookieOnly.headers.get("set-cookie"), null, "not re-issued on every call");
    assert.equal((await post({ body: { token: "legacy" } })).status, 200, "the stored copy still works meanwhile");
  });
  await t.test("the service worker's call: an empty JSON object and only the cookie", async () => {
    // pushsubscriptionchange in public/sw.js sends exactly this, with no page open.
    const call = (cookie?: string) => session.POST(new Request("https://board.test/api/session", {
      method: "POST",
      headers: { "Content-Type": "application/json", "sec-fetch-site": "same-origin", ...(cookie ? { cookie: `bh_device=${cookie}` } : {}) },
      body: JSON.stringify({}),
    }));
    const res = await call("legacy");
    assert.equal(res.status, 200);
    assert.equal(await verifyAccessToken((await res.json()).accessToken), "d-legacy");
    assert.equal((await call()).status, 401);
  });
  await t.test("a row with no hash matches on plaintext, from two tabs at once, and is backfilled", async () => {
    const row = device("old-app", false);
    assert.deepEqual((await Promise.all([1, 2].map(() => post({ body: { token: "old-app" } })))).map((r) => r.status), [200, 200]);
    assert.equal(row.token_hash, sha("old-app"));
    assert.equal((await post({ cookie: "old-app" })).status, 200);
    assert.equal((await post({ cookie: sha("old-app") })).status, 403, "a leaked hash is not a credential");
  });
  await t.test("either credential can rescue the other", async () => {
    device("dead").revoked_at = "2026-01-01";
    assert.equal(cookieOf(await post({ cookie: "dead", body: { token: "legacy" } })), "legacy");
    assert.equal((await post({ cookie: "legacy", body: { token: "dead" } })).status, 200);
  });
  await t.test("none 401, unknown or revoked 403 with the cookie kept, outage 503", async () => {
    assert.equal((await post({})).status, 401);
    assert.equal((await post({ body: { token: 7 } })).status, 401);
    assert.equal((await post({ cookie: "nobody" })).status, 403);
    member.revoked_at = "2026-01-01";
    const off = await post({ cookie: "legacy" });
    member.revoked_at = null;
    assert.equal(off.status, 403);
    assert.equal(off.headers.get("set-cookie"), null);
    assert.equal((await post({ cookie: "legacy" })).status, 200, "back on, with no new code");
    db.state.down = true;
    const down = await post({ cookie: "legacy" });
    db.state.down = false;
    assert.equal(down.status, 503);
    assert.equal(down.headers.get("set-cookie"), null);
  });
  await t.test("a cookie not seen for a day is re-issued", async () => {
    device("sleepy").last_seen_at = "2026-01-01T00:00:00Z";
    assert.equal(cookieOf(await post({ cookie: "sleepy" })), "sleepy");
    assert.equal(cookieOf(await post({ cookie: "sleepy" })), undefined);
  });
  await t.test("sign-out revokes and clears, can be repeated, and never pretends", async () => {
    const row = device("leaver");
    db.tables.push_subscriptions.push({ endpoint: "mine", device_id: row.id }, { endpoint: "other", device_id: "d-legacy" });
    const { accessToken } = await (await post({ cookie: "leaver" })).json();
    assert.equal((await session.DELETE(request("DELETE", { cookie: "leaver", site: "cross-site" }))).status, 403);
    db.state.down = true;
    const failed = await session.DELETE(request("DELETE", { cookie: "leaver" }));
    db.state.down = false;
    assert.equal(failed.status, 503);
    assert.equal(failed.headers.get("set-cookie"), null);
    assert.equal(row.revoked_at, null);
    assert.equal(db.tables.push_subscriptions.length, 2, "a failed sign-out leaves alerts on");
    for (let i = 0; i < 2; i++) {
      const res = await session.DELETE(request("DELETE", { cookie: "leaver" }));
      assert.equal(res.status, 200);
      assert.equal(cookieOf(res), "");
    }
    assert.ok(row.revoked_at);
    assert.deepEqual(db.tables.push_subscriptions.map((x) => x.endpoint), ["other"]);
    assert.equal(await verifyAccessToken(accessToken), null);
    assert.equal((await post({ cookie: "leaver" })).status, 403);
  });
});

test("enrolment", async (t) => {
  const db = fakeDb();
  useFakeSupabase(t, db.fetch, { VERCEL: "1" });
  const { POST } = await import("../app/api/enroll/route");
  const { clientAddress } = await import("../lib/access-limit");
  const limited: { key: string }[] = [];
  let refuse = "";
  db.state.rpc.check_rate_limit = (a) => { limited.push({ key: a.p_key }); return !(refuse && a.p_key.startsWith(refuse)); };
  let stored: Record<string, string> = {};
  db.state.rpc.enroll_device_v2 = (a) => {
    stored = a;
    return [a.p_code === "GOOD" ? { device_id: "d1", error_code: null } : { device_id: null, error_code: a.p_code === "FULL" ? "device_limit" : "invalid_code" }];
  };
  const attempt = (code: string, headers: Record<string, string> = {}) => POST(new Request("https://board.test/api/enroll", {
    method: "POST", headers: { "x-vercel-forwarded-for": "203.0.113.7", ...headers }, body: JSON.stringify({ code }),
  }));

  await t.test("the token goes in the cookie, its hash to the database, and neither in the body", async () => {
    const res = await attempt("GOOD");
    assert.equal(res.status, 201);
    const token = cookieOf(res)!;
    assert.equal(stored.p_token_hash, sha(token));
    const text = await res.text();
    assert.ok(!text.includes(token) && !text.includes(sha(token)));
    assert.equal((await attempt("BAD")).status, 403);
    assert.match((await (await attempt("FULL")).json()).error, /maximum/);
    assert.equal((await attempt("GOOD", { "sec-fetch-site": "cross-site" })).status, 403);
  });
  await t.test("a device already on this member's code is told so, not enrolled again", async () => {
    const member = { id: "m1", label: "Jane", code: "GOOD", invite_token: "long-Link_token", revoked_at: null as string | null };
    const mine = { id: "d-mine", member_id: "m1", token_hash: sha("mine"), revoked_at: null as string | null };
    db.tables.members.push(member, { ...member, id: "m2", code: "FULL", invite_token: null });
    db.tables.member_devices.push(mine);
    const cookie = { cookie: "bh_device=mine" };
    for (const code of ["GOOD", " go-od ", "long-Link_token"]) {
      stored = {};
      const res = await attempt(code, cookie);
      assert.equal(res.status, 200, code);
      assert.deepEqual(await res.json(), { ok: true, error: "You're in. Reload this page." });
      assert.deepEqual([stored, res.headers.get("set-cookie")], [{}, null], "no slot used, no new credential");
    }
    // Anyone else's code, a wrong one, no cookie or a dead one: exactly as before.
    assert.equal((await attempt("FULL", cookie)).status, 403);
    assert.equal((await attempt("BAD", cookie)).status, 403);
    assert.equal((await attempt("LONG-LINK_TOKEN", cookie)).status, 403);
    assert.equal((await attempt("GOOD", { cookie: "bh_device=nobody" })).status, 201);
    mine.revoked_at = "2026-01-01";
    assert.equal((await attempt("GOOD", cookie)).status, 201);
    mine.revoked_at = null;
    refuse = "enrol:all";
    assert.equal((await attempt("GOOD", cookie)).status, 429);
    refuse = "";
    assert.equal((await (await attempt("GOOD")).json()).error, "You're in. Reload this page.");
  });
  await t.test("a forged x-forwarded-for doesn't change who you are, and no raw address is stored", async () => {
    limited.length = 0;
    await attempt("BAD", { "x-forwarded-for": "1.1.1.1" });
    await attempt("BAD", { "x-forwarded-for": "2.2.2.2" });
    assert.equal(limited.length, 4);
    assert.equal(limited[0].key, limited[2].key);
    assert.match(limited[0].key, /^enrol:ip:[0-9a-f]{64}$/);
  });
  await t.test("over the limit is a clear 429; the address limit stops before the shared one", async () => {
    limited.length = 0;
    refuse = "enrol:ip:";
    const res = await attempt("GOOD");
    assert.equal(res.status, 429);
    assert.equal(res.headers.get("retry-after"), "600");
    assert.match((await res.json()).error, /10 minutes/);
    assert.equal(limited.length, 1);
    refuse = "enrol:all";
    assert.equal((await attempt("GOOD")).status, 429);
    refuse = "";
  });
  await t.test("a broken limiter fails closed", async () => {
    const working = db.state.rpc.check_rate_limit;
    stored = {};
    db.state.rpc.check_rate_limit = () => null;
    const res = await attempt("GOOD");
    db.state.rpc.check_rate_limit = working;
    assert.equal(res.status, 503);
    assert.equal(res.headers.get("set-cookie"), null);
    assert.deepEqual(stored, {}, "no code was tried");
  });
  await t.test("addresses", () => {
    const at = (v: string) => clientAddress(new Request("https://x.test", { headers: { "x-vercel-forwarded-for": v } }));
    assert.deepEqual(["2001:db8:1:2:aaaa::1", "2001:0db8:1:2::9", "2001:db8::9", "::1", "::ffff:203.0.113.7", "nonsense"].map(at),
      ["2001:db8:1:2::/64", "2001:db8:1:2::/64", "2001:db8:0:0::/64", "0:0:0:0::/64", "203.0.113.7", null]);
    delete process.env.VERCEL;
    assert.equal(at("203.0.113.7"), null, "off Vercel the header is only the client's word");
    process.env.VERCEL = "1";
  });
});
