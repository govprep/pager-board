import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { SignJWT } from "jose";
import { makeTestDb } from "./pglite";
import { postgrestOver } from "./access-postgrest";
import { useFakeSupabase } from "./access-fake-db";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("admin API against the real schema", async (t) => {
  const db = await makeTestDb();
  t.after(() => db.close());
  const pg = postgrestOver(db);
  useFakeSupabase(t, pg.fetch, { BOARD_URL: "https://board.test/" });
  const one = async (sql: string, p: unknown[] = []) => (await db.query<any>(sql, p)).rows[0];
  const members = await import("../app/api/admin/members/route");
  const member = await import("../app/api/admin/members/[id]/route");
  const devices = await import("../app/api/admin/devices/[id]/route");
  const { mintAccessToken } = await import("../lib/access");

  const addMember = async (label: string, code: string) =>
    (await one("insert into members(label,code,invite_token) values($1,$2,$3) returning id", [label, code, `long-${code}`])).id as string;
  const addDevice = async (memberId: string, token: string, admin = false) => (await one(
    "insert into member_devices(member_id,device_token,token_hash,is_admin,user_agent) values($1,$2,$3,$4,'iPhone') returning id",
    [memberId, token, sha(token), admin])).id as string;
  const boss = await addMember("Boss", "BOSS2345");
  const bossPhone = await addDevice(boss, "secret-boss-phone", true);
  const bossLaptop = await addDevice(boss, "secret-boss-laptop");
  const jane = await addMember("Jane", "JANE2345");
  const janePhone = await addDevice(jane, "secret-jane-phone");
  await db.query("insert into push_subscriptions(endpoint,p256dh,auth,device_id) values('https://push.test/secret-endpoint','x','x',$1)", [janePhone]);
  const adminToken = await mintAccessToken(bossPhone);

  // Every response the API gives in this file passes through here.
  async function check(res: Response) {
    const text = await res.text();
    for (const secret of ["token_hash", "tokenHash", "device_token", "deviceToken", "secret-", sha("secret-boss-phone"), sha("secret-jane-phone")]) {
      assert.ok(!text.includes(secret), `response leaked ${secret}`);
    }
    return { status: res.status, body: JSON.parse(text) };
  }
  const req = (method: string, token: string | null, body?: unknown) => new Request("https://other.test/api/admin", {
    method, headers: token ? { authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const at = (id: string) => ({ params: Promise.resolve({ id }) });
  const api = {
    list: async (tok: string | null = adminToken) => check(await members.GET(req("GET", tok))),
    add: async (body: unknown, tok: string | null = adminToken) => check(await members.POST(req("POST", tok, body))),
    patch: async (id: string, body: unknown, tok: string | null = adminToken) => check(await member.PATCH(req("PATCH", tok, body), at(id))),
    remove: async (id: string, tok: string | null = adminToken) => check(await member.DELETE(req("DELETE", tok), at(id))),
    revoke: async (id: string, tok: string | null = adminToken) => check(await devices.DELETE(req("DELETE", tok), at(id))),
  };
  const everyRoute = async (tok: string | null) => [
    await api.list(tok), await api.add({ label: "Intruder" }, tok), await api.patch(jane, { label: "Changed" }, tok),
    await api.remove(jane, tok), await api.revoke(janePhone, tok),
  ].map((r) => r.status);
  const untouched = async () => {
    assert.equal(Number((await one("select count(*) n from members")).n), 2);
    assert.equal((await one("select label from members where id=$1", [jane])).label, "Jane");
    assert.equal((await one("select revoked_at from member_devices where id=$1", [janePhone])).revoked_at, null);
  };
  const all = (status: number) => Array(5).fill(status);

  await t.test("every route refuses a normal member, an anonymous caller and forged tokens", async () => {
    assert.deepEqual(await everyRoute(await mintAccessToken(janePhone)), all(403));
    assert.deepEqual(await everyRoute(await mintAccessToken(bossLaptop)), all(403), "the flag is per device, not per person");
    assert.deepEqual(await everyRoute(null), all(401));
    const claims = { role: "authenticated", is_admin: true };
    const sign = (key: string, sub: string) => new SignJWT(claims).setProtectedHeader({ alg: "HS256" })
      .setSubject(sub).setAudience("authenticated").setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(key));
    assert.deepEqual(await everyRoute(await sign("x".repeat(40), bossPhone)), all(401), "signed with another key");
    assert.deepEqual(await everyRoute(await sign(process.env.SUPABASE_JWT_SECRET!, janePhone)), all(403), "a claim is not the flag");
    const [head, , sig] = (await mintAccessToken(janePhone)).split(".");
    const [, bossPayload] = adminToken.split(".");
    assert.deepEqual(await everyRoute([head, bossPayload, sig].join(".")), all(401), "payload swapped for an admin's");
    const none = Buffer.from('{"alg":"none"}').toString("base64url");
    assert.deepEqual(await everyRoute(`${none}.${bossPayload}.`), all(401), "unsigned");
    await untouched();
  });
  await t.test("the same token stops working the moment the flag, device or member goes", async () => {
    assert.equal((await api.list()).status, 200);
    await db.query("update member_devices set is_admin=false where id=$1", [bossPhone]);
    assert.deepEqual(await everyRoute(adminToken), all(403));
    await db.query("update member_devices set is_admin=true, revoked_at=now() where id=$1", [bossPhone]);
    assert.deepEqual(await everyRoute(adminToken), all(401));
    await db.query("update member_devices set revoked_at=null where id=$1", [bossPhone]);
    await db.query("update members set revoked_at=now() where id=$1", [boss]);
    assert.deepEqual(await everyRoute(adminToken), all(401));
    await db.query("update members set revoked_at=null where id=$1", [boss]);
    pg.state.down = true;
    assert.deepEqual(await everyRoute(adminToken), all(503), "an outage refuses too");
    pg.state.down = false;
    await untouched();
    assert.equal((await api.list()).status, 200);
  });
  await t.test("listing shows devices and alert status", async () => {
    const { body } = await api.list();
    assert.equal(body.currentDeviceId, bossPhone);
    assert.equal(body.currentMemberId, boss);
    const [b, j] = body.members;
    assert.deepEqual([b.label, j.label], ["Boss", "Jane"]);
    assert.equal(j.link, "https://board.test/?code=JANE2345");
    assert.deepEqual(Object.keys(j.devices[0]).sort(), ["alerts", "claimedAt", "id", "isAdmin", "lastSeenAt", "revokedAt", "userAgent"]);
    assert.equal(j.devices[0].alerts, true);
    assert.deepEqual(b.devices.map((d: any) => [d.isAdmin, d.alerts]).sort(), [[false, false], [true, false]]);
  });
  await t.test("nothing here can grant admin", async () => {
    for (const key of ["isAdmin", "is_admin", "devices"]) {
      assert.equal((await api.add({ label: "X", [key]: true })).status, 422);
      assert.equal((await api.patch(jane, { [key]: true })).status, 422);
    }
    assert.equal(Number((await one("select count(*) n from member_devices where is_admin")).n), 1);
    await untouched();
  });
  await t.test("bad input is refused", async () => {
    for (const body of [null, [], {}, { label: " " }, { label: "x".repeat(81) }, { label: "A", maxDevices: 0 }, { label: "A", maxDevices: 1.5 }, { label: "A", maxDevices: "3" }]) {
      assert.ok([400, 422].includes((await api.add(body)).status), JSON.stringify(body));
    }
    for (const body of [{}, { revoked: "no" }, { newCode: false }, { maxDevices: 999 }]) assert.equal((await api.patch(jane, body)).status, 422);
    assert.equal((await api.patch("not-an-id", { label: "x" })).status, 404);
    assert.equal((await api.remove("00000000-0000-4000-8000-000000000000")).status, 404);
  });
  await t.test("add, rename, limit, new code, off and on, delete", async () => {
    const added = await api.add({ label: "  Sam\nSmith " });
    assert.equal(added.status, 201);
    const sam = added.body.member;
    assert.equal(sam.label, "Sam Smith");
    assert.equal(sam.maxDevices, 3);
    assert.match(sam.code, /^[A-HJ-NP-Z2-9]{8}$/);
    assert.equal(sam.link, `https://board.test/?code=${sam.code}`);
    const changed = await api.patch(jane, { label: "Jane S", maxDevices: 5 });
    assert.deepEqual([changed.body.member.label, changed.body.member.maxDevices, changed.body.member.code], ["Jane S", 5, "JANE2345"]);

    const enrol = async (code: string) => (await one("select * from enroll_device_v2($1,$2,'ua')", [code, sha(`secret-${code}-${Math.random()}`)])).error_code;
    assert.equal(await enrol("long-JANE2345"), null);
    const fresh = (await api.patch(jane, { newCode: true })).body.member.code;
    assert.notEqual(fresh, "JANE2345");
    assert.equal(await enrol("JANE2345"), "invalid_code");
    assert.equal(await enrol("long-JANE2345"), "invalid_code", "the old long link dies with the old code");
    assert.equal(await enrol(fresh), null);

    assert.ok((await api.patch(jane, { revoked: true })).body.member.revokedAt);
    assert.equal(await enrol(fresh), "invalid_code");
    assert.equal((await api.patch(jane, { revoked: false })).body.member.revokedAt, null);

    assert.equal((await api.revoke(janePhone)).status, 200);
    assert.equal((await api.revoke(janePhone)).status, 404);
    const listed = (await api.list()).body.members.find((m: any) => m.id === jane).devices.find((d: any) => d.id === janePhone);
    assert.ok(listed.revokedAt);
    assert.equal(listed.alerts, false, "a signed-out device gets no alerts");
    assert.equal((await api.remove(jane)).status, 200);
    assert.equal(await one("select 1 from member_devices where member_id=$1", [jane]), undefined);
    assert.equal(await one("select 1 from push_subscriptions"), undefined);
  });
  await t.test("an admin can't lock themselves out", async () => {
    assert.equal((await api.remove(boss)).status, 409);
    assert.equal((await api.remove(boss.toUpperCase())).status, 409);
    assert.equal((await api.patch(boss, { revoked: true })).status, 409);
    assert.equal((await api.revoke(bossPhone)).status, 409);
    assert.equal((await api.revoke(bossPhone.toUpperCase())).status, 409);
    assert.equal((await api.patch(boss, { label: "The Boss" })).status, 200);
    assert.equal((await api.revoke(bossLaptop)).status, 200, "their other devices are fair game");
    assert.equal((await api.list()).status, 200);
  });
});
