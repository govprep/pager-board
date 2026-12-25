// The browser tests are only as good as the Supabase they run against, so the
// app's own server code and the real supabase-js are run against it here. This
// also covers enrol → session → read end to end without a browser.

import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { startFakeSupabase } from "../e2e/support/fake-supabase";

let server: Awaited<ReturnType<typeof startFakeSupabase>>;

async function control(action: string, body: unknown = {}) {
  const res = await fetch(`${server.url}/__test/${action}`, { method: "POST", body: JSON.stringify(body) });
  assert.ok(res.ok, await res.clone().text());
  return await res.json();
}
const sql = (text: string, params: unknown[] = []) => control("sql", { sql: text, params });
const post = (body: unknown) => new Request("http://localhost/", { method: "POST", body: JSON.stringify(body) });

before(async () => {
  server = await startFakeSupabase(0);
  // Read once, when lib/supabase.ts is first imported by the tests below.
  process.env.NEXT_PUBLIC_SUPABASE_URL = server.url;
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key";
  process.env.SUPABASE_JWT_SECRET = "test-only-jwt-secret-of-at-least-32-characters";
  await sql("insert into public.members (label, code, max_devices) values ('Tester', 'GOODCODE', 1)");
  for (const [id, no, unit, at] of [
    ["26-1-A", "26-1", "STSUTTO1", "2026-12-25T01:00:00Z"],
    ["26-1-B", "26-1", "STGUNDA1", "2026-12-25T01:00:00Z"],
    ["26-2-A", "26-2", "100% (ODD), \"UNIT\"", "2026-12-25T02:00:00Z"],
  ]) {
    await sql("insert into public.incidents (id, incident_no, type, unit, raw, received_at) values ($1, $2, 'GRASS', $3, $3, $4)", [id, no, unit, at]);
  }
});
after(() => server.close());

test("enrol, exchange and verify work through the real routes, and revoking stops them", async () => {
  const enroll = await import("@/app/api/enroll/route");
  assert.equal((await enroll.POST(post({ code: "WRONG" }))).status, 403);
  assert.equal((await enroll.POST(post({ code: "goodcode", userAgent: "test" }))).status, 201);
  assert.equal((await enroll.POST(post({ code: "GOODCODE" }))).status, 403, "one device is the limit");

  const { mintAccessToken, verifyAccessToken } = await import("@/lib/access");
  const [{ id }] = await sql("select id from public.member_devices");
  const token = await mintAccessToken(id);
  assert.equal(await verifyAccessToken(token), id);

  const { GET } = await import("@/app/api/incidents/route");
  const read = () => GET(new Request("http://localhost/api/incidents", { headers: { Authorization: `Bearer ${token}` } }));
  assert.equal((await read()).status, 200);
  // The filter that matters is on the embedded member, not the device itself.
  await sql("update public.members set revoked_at = now()");
  assert.equal(await verifyAccessToken(token), null);
  assert.equal((await read()).status, 401);
});

test("listing pages in keyset order, and search text cannot reshape the filter", async () => {
  const { listIncidents, searchIncidents } = await import("@/lib/store");
  const all = await listIncidents();
  assert.deepEqual(all.map(({ id }) => id), ["26-2-A", "26-1-B", "26-1-A"]);
  const older = await listIncidents(10, all[1].receivedAt, all[1].id);
  assert.deepEqual(older.map(({ id }) => id), ["26-1-A"]);
  assert.deepEqual((await searchIncidents("100% (ODD), \"UNIT\"", 10)).incidents.map(({ id }) => id), ["26-2-A"]);
  assert.deepEqual((await searchIncidents("100_", 10)).incidents, []);
});

test("a filter on a key inside a JSON column works, as /api/push/status needs", async () => {
  const { supabase } = await import("@/lib/supabase");
  const [{ id }] = await sql("select id from public.member_devices limit 1");
  for (const [key, payload] of [["seeded", {}], ["real", { title: "Grass fire" }]] as const) {
    await sql("insert into public.push_deliveries (device_id, group_key, kind, dedupe_key, payload, expires_at) values ($1, 'g', 'new', $2, $3, now())", [id, key, payload]);
  }
  const { data, error } = await supabase.from("push_deliveries").select("dedupe_key").eq("device_id", id).not("payload->>title", "is", null);
  assert.equal(error, null);
  assert.deepEqual(data, [{ dedupe_key: "real" }]);
});

test("writes, upserts, embeds, counts and functions behave as PostgREST does", async () => {
  const { supabase } = await import("@/lib/supabase");
  const upsert = await supabase.from("incidents").upsert([{ id: "26-3-A", incident_no: "26-3", type: "OLD" }], { onConflict: "id" }).select();
  assert.equal(upsert.error, null);
  await supabase.from("incidents").upsert([{ id: "26-3-A", incident_no: "26-3", type: "NEW" }], { onConflict: "id" });
  const { data } = await supabase.from("incidents").select("type").eq("id", "26-3-A").single();
  assert.deepEqual(data, { type: "NEW" });

  const { data: members } = await supabase.from("members").select("label, devices:member_devices(user_agent)");
  assert.deepEqual(members, [{ label: "Tester", devices: [{ user_agent: "test" }] }]);

  const { count } = await supabase.from("incidents").select("id", { count: "exact", head: true }).in("incident_no", ["26-1", "26-3"]);
  assert.equal(count, 3);
  const { data: missing, error } = await supabase.from("incidents").select("id").eq("id", "nope").maybeSingle();
  assert.deepEqual([missing, error], [null, null]);

  assert.equal((await supabase.rpc("check_rate_limit", { p_key: "k", p_limit: 1, p_window_seconds: 60 })).data, true);
  assert.equal((await supabase.rpc("check_rate_limit", { p_key: "k", p_limit: 1, p_window_seconds: 60 })).data, false);

  await supabase.from("incidents").delete().eq("id", "26-3-A");
  assert.equal((await supabase.from("incidents").select("id").eq("id", "26-3-A")).data?.length, 0);
  assert.ok((await supabase.from("not_a_table").select("*")).error);
});

test("Realtime delivers an inserted row to a subscribed supabase-js client", async () => {
  const { supabase } = await import("@/lib/supabase");
  let arrived!: (row: Record<string, unknown>) => void;
  const row = new Promise<Record<string, unknown>>((resolve) => { arrived = resolve; });
  const channel = supabase.channel("incidents-live")
    .on("postgres_changes", { event: "*", schema: "public", table: "incidents" }, (payload) => arrived(payload.new));
  await new Promise<void>((resolve, reject) => channel.subscribe((status, error) => {
    if (status === "SUBSCRIBED") resolve();
    else if (status !== "CLOSED") reject(error ?? new Error(status));
  }));
  await control("live", { table: "incidents", record: { id: "26-9-A", incident_no: "26-9", unit: "STHALL1" } });
  assert.equal((await row).unit, "STHALL1");
  await supabase.removeAllChannels();
  await supabase.realtime.disconnect();
});
