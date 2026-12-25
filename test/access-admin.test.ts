import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { SignJWT } from "jose";
import { fakeDb, useFakeSupabase } from "./access-fake-db";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

test("admin API: who is refused, and what is never said", async (t) => {
  const db = fakeDb();
  useFakeSupabase(t, db.fetch, { BOARD_URL: "https://board.test/" });
  const members = await import("../app/api/admin/members/route");
  const member = await import("../app/api/admin/members/[id]/route");
  const devices = await import("../app/api/admin/devices/[id]/route");
  const { mintAccessToken } = await import("../lib/access");
  const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const person = (n: number, label: string) => {
    const row = { id: uuid(n), label, code: `CODE234${n}`, invite_token: `secret-invite-${n}`, max_devices: 3, created_at: "2026-01-01", revoked_at: null as string | null };
    db.tables.members.push(row);
    return row;
  };
  const device = (n: number, memberId: string, is_admin = false) => {
    const row = { id: uuid(n), member_id: memberId, device_token: `secret-${n}`, token_hash: sha(`secret-${n}`), user_agent: "iPhone",
      claimed_at: "2026-01-01", last_seen_at: null, revoked_at: null as string | null, is_admin };
    db.tables.member_devices.push(row);
    return row;
  };
  const boss = person(1, "Boss"), jane = person(2, "Jane");
  const bossPhone = device(11, boss.id, true), bossLaptop = device(12, boss.id), janePhone = device(21, jane.id);
  db.tables.push_subscriptions.push({ endpoint: "https://push.test/secret-endpoint", auth: "secret-auth", device_id: janePhone.id });
  const adminToken = await mintAccessToken(bossPhone.id);

  // Every response in this test comes through here. The fake returns whole rows,
  // so this fails if any route forwards one.
  async function check(res: Response) {
    const text = await res.text();
    for (const secret of ["token_hash", "tokenHash", "device_token", "deviceToken", "invite_token", "secret-", ...db.tables.member_devices.map((d) => d.token_hash)]) {
      assert.ok(!text.includes(secret), `response leaked ${secret}`);
    }
    return { status: res.status, body: JSON.parse(text) };
  }
  const req = (method: string, token: string | null, body?: unknown) => new Request("https://board.test/api/admin", {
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
  /** Every route must answer `status`, and none may have written anything. */
  async function refusedEverywhere(tok: string | null, status: number, why: string) {
    const writes = db.state.writes.length;
    const got = [
      await api.list(tok), await api.add({ label: "Intruder" }, tok), await api.patch(jane.id, { label: "Changed" }, tok),
      await api.remove(jane.id, tok), await api.revoke(janePhone.id, tok),
    ].map((r) => r.status);
    assert.deepEqual(got, Array(5).fill(status), why);
    assert.equal(db.state.writes.length, writes, `${why}: nothing written`);
  }
  const sign = (claims: Record<string, unknown>, sub: string, key = process.env.SUPABASE_JWT_SECRET!) =>
    new SignJWT({ role: "authenticated", ...claims }).setProtectedHeader({ alg: "HS256" })
      .setSubject(sub).setAudience("authenticated").setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(key));

  await t.test("a normal member, an admin's other device, and nobody at all", async () => {
    await refusedEverywhere(await mintAccessToken(janePhone.id), 403, "normal member");
    await refusedEverywhere(await mintAccessToken(bossLaptop.id), 403, "the flag is per device");
    await refusedEverywhere(null, 401, "anonymous");
    await refusedEverywhere(bossPhone.device_token, 401, "a device token is not an access token");
    await refusedEverywhere(process.env.SUPABASE_SERVICE_ROLE_KEY!, 401, "nor is the service key");
  });
  await t.test("forged and altered tokens", async () => {
    await refusedEverywhere(await sign({ is_admin: true }, bossPhone.id, "x".repeat(40)), 401, "signed with another key");
    await refusedEverywhere(await sign({ is_admin: true, isAdmin: true }, janePhone.id), 403, "a claim is not the flag");
    const [head, , sig] = (await mintAccessToken(janePhone.id)).split(".");
    const payload = adminToken.split(".")[1];
    await refusedEverywhere(`${head}.${payload}.${sig}`, 401, "an admin's payload on another signature");
    await refusedEverywhere(`${Buffer.from('{"alg":"none"}').toString("base64url")}.${payload}.`, 401, "unsigned");
  });
  await t.test("an admin's own token, the moment the flag, device or member goes", async () => {
    assert.equal((await api.list()).status, 200);
    bossPhone.is_admin = false;
    await refusedEverywhere(adminToken, 403, "flag removed");
    bossPhone.is_admin = true;
    bossPhone.revoked_at = "2026-12-01";
    await refusedEverywhere(adminToken, 401, "revoked device, flag still set");
    bossPhone.revoked_at = null;
    boss.revoked_at = "2026-12-01";
    await refusedEverywhere(adminToken, 401, "revoked member");
    boss.revoked_at = null;
    db.state.down = true;
    await refusedEverywhere(adminToken, 503, "database down");
    db.state.down = false;
    assert.equal((await api.list()).status, 200);
  });
  await t.test("no query asks for a secret column, and nothing can grant admin", async () => {
    db.state.requests.length = 0;
    const { body } = await api.list();
    assert.equal(body.currentDeviceId, bossPhone.id);
    assert.equal(body.currentMemberId, boss.id);
    const listed = body.members[1];
    assert.equal(listed.link, "https://board.test/?code=CODE2342");
    assert.deepEqual(Object.keys(listed.devices[0]).sort(), ["alerts", "claimedAt", "id", "isAdmin", "lastSeenAt", "revokedAt", "userAgent"]);
    assert.equal(listed.devices[0].alerts, true);
    for (const key of ["isAdmin", "is_admin", "devices"]) {
      assert.equal((await api.add({ label: "X", [key]: true })).status, 422);
      assert.equal((await api.patch(jane.id, { [key]: true })).status, 422);
    }
    const added = await api.add({ label: "  Sam\nSmith " });
    assert.equal(added.status, 201);
    assert.equal(added.body.member.label, "Sam Smith");
    assert.equal((await api.patch(jane.id, { label: "Jane S", maxDevices: 5, revoked: true, newCode: true })).status, 200);
    assert.ok(!/device_token|token_hash|select=\*/.test(db.state.requests.join("\n")));
    assert.ok(db.state.writes.every((w) => !w.body || !("is_admin" in w.body)));
    assert.equal(db.tables.members.find((m) => m.id === jane.id)!.invite_token, null, "a new code ends the old long link");
  });
  await t.test("an admin can't lock themselves out", async () => {
    const writes = db.state.writes.length;
    for (const id of [boss.id, boss.id.toUpperCase()]) {
      assert.equal((await api.remove(id)).status, 409);
      assert.equal((await api.patch(id, { revoked: true })).status, 409);
      assert.equal((await api.patch(id, { label: "x", revoked: true })).status, 409);
    }
    assert.equal((await api.revoke(bossPhone.id)).status, 409);
    assert.equal(db.state.writes.length, writes);
    assert.equal((await api.revoke(bossLaptop.id)).status, 200);
    assert.equal((await api.revoke(bossLaptop.id)).status, 404);
    assert.equal((await api.remove(jane.id)).status, 200);
    assert.equal((await api.remove("not-an-id")).status, 404);
  });
});

test("codes keep their format and draw evenly", async () => {
  const { generateCode, inviteLink } = await import("../lib/access-code");
  const seen = new Map<string, number>();
  for (let i = 0; i < 4000; i++) {
    const code = generateCode();
    assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
    for (const c of code) seen.set(c, (seen.get(c) ?? 0) + 1);
  }
  assert.equal(seen.size, 32);
  for (const n of seen.values()) assert.ok(n > 750 && n < 1250, String(n)); // 1000 expected, sd ~31
  assert.equal(inviteLink("https://b.test/", "ABCD"), "https://b.test/?code=ABCD");
});

test("ingest key", async (t) => {
  useFakeSupabase(t, async () => { throw new Error("no network"); });
  const { POST, DELETE } = await import("../app/api/incidents/route");
  // An unparseable body stops an authorised request at 400, before any database.
  const send = async (handler: (req: Request) => Promise<Response>, key: string) => (await handler(new Request("https://b.test/api/incidents", {
    method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: "{",
  }))).status;
  const service = "local-test-service-key";
  assert.equal(await send(POST, service), 400);
  process.env.INGEST_API_KEY = "";
  assert.equal(await send(POST, service), 400, "blank counts as unset");
  process.env.INGEST_API_KEY = "ingest-key";
  assert.equal(await send(POST, "ingest-key"), 400);
  assert.equal(await send(POST, service), 401);
  assert.equal(await send(POST, "ingest-kez"), 401);
  assert.equal(await send(DELETE, "ingest-key"), 401, "the ingest key can't wipe the board");
});
