// The write path's side of alerting: a page reaches the phones' queue without
// waiting for Slack, and the source isn't held up by either. Drives makeWriter
// with the real Supabase client over a stubbed fetch, so it also pins the
// requests the push code makes to what PostgREST expects.
//
// Run: npm test

import test from "node:test";
import assert from "node:assert/strict";
import { httpError, captureSends } from "./push-testkit";
import { makeWriter } from "./poster";

test("a hung Slack delays neither the phones nor the source", async (t) => {
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "key";
  process.env.SLACK_BOT_TOKEN = "token";
  process.env.SLACK_DEFAULT_CHANNEL = "C1";
  captureSends(() => { throw httpError(500); });

  const row = {
    id: "26-000001-CMEASCR1", incident_no: "26-000001", type: "Structure fire", unit: "CMEASCR1",
    location: "RINGWOOD RD,KIAMA (NSW),2533", received_at: new Date().toISOString(), raw: "", pushed_at: null,
  };
  const device = { endpoint: "https://fcm.googleapis.com/a", device_id: "d1", created_at: row.received_at, prefs_set_at: null, alert_all: true, lgas: [], stations: [], quiet_start: null, quiet_end: null };
  const seen: Array<{ method: string; url: URL; prefer: string; body: any }> = [];
  let slackCalls = 0;
  const realFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    if (url.host === "slack.com") { slackCalls++; return new Promise(() => {}); }
    const method = init.method ?? "GET";
    seen.push({ method, url, prefer: new Headers(init.headers).get("prefer") ?? "", body: init.body ? JSON.parse(init.body) : null });
    const table = url.pathname.replace("/rest/v1/", "");
    const reply = table === "incidents" && (method === "POST" || url.searchParams.get("select") !== "id,location,coords") ? [row]
      : table === "push_subscriptions" ? [device] : [];
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const { post } = makeWriter({ deliverPushes: false });
  await post([{ raw: "CMEASCR1 - 26-000001 - Structure fire - FIRECALL - RINGWOOD RD,KIAMA (NSW),2533" }], "test");

  const claimed = () => seen.some((s) => s.url.pathname.endsWith("/rpc/claim_push_deliveries"));
  for (let i = 0; i < 200 && !(claimed() && slackCalls); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(slackCalls, 1, "Slack was called, and is still hanging");
  assert.ok(claimed(), "sending started anyway");

  const queued = seen.find((s) => s.method === "POST" && s.url.pathname.endsWith("/push_deliveries"))!;
  assert.equal(queued.url.searchParams.get("on_conflict"), "device_id,dedupe_key");
  assert.match(queued.prefer, /resolution=ignore-duplicates/);
  assert.equal(queued.body[0].dedupe_key, "new:26-000001");
  const subs = seen.find((s) => s.url.pathname.endsWith("/push_subscriptions"))!.url.searchParams;
  assert.equal(subs.get("member_devices.revoked_at"), "is.null");
  assert.equal(subs.get("member_devices.members.revoked_at"), "is.null");
});
