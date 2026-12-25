import test from "node:test";
import assert from "node:assert/strict";
import { NextResponse } from "next/server";
import { fakeDb } from "../test/health-fakedb";
import { makeHealthHandler } from "./health-handler";

// lib/supabase.ts builds its client on import. Nothing listens on this port.
process.env.NEXT_PUBLIC_SUPABASE_URL ||= "http://127.0.0.1:1";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "local-test-service-key";

const req = new Request("http://localhost/api/health");

test("GET /api/health answers admins and nobody else", async () => {
  const { gateFrom } = await import("./health-auth");
  const { db, tables } = fakeDb();
  const at = new Date().toISOString();
  tables.feeder_health.push({ source: "_feeder", last_ok_at: at, detail: { startedAt: at } }, { source: "pocsag", last_ok_at: at, detail: {} });

  const ok = await makeHealthHandler(async () => "device", db)(req);
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get("cache-control"), "no-store");
  const body = await ok.json();
  assert.equal(body.feeder.stale, false);
  assert.ok(body.feeder.upAt);
  assert.equal(body.sources[0].source, "pocsag");
  assert.deepEqual(Object.keys(body.push).sort(),
    ["expired24h", "failed24h", "medianLatencySeconds", "oldestPendingSeconds", "pending", "sent24h"]);

  let touched = false;
  const spy = { from() { touched = true; throw new Error("no"); } } as never;
  const denied = await makeHealthHandler(async () => NextResponse.json({ error: "no" }, { status: 403 }), spy)(req);
  assert.equal(denied.status, 403);
  for (const bad of [undefined, null, "", {}, true]) {
    assert.equal((await makeHealthHandler(async () => bad as never, spy)(req)).status, 403);
  }
  assert.equal((await makeHealthHandler(async () => { throw new Error("x"); }, spy)(req)).status, 503);
  assert.equal((await makeHealthHandler(gateFrom({}), spy)(req)).status, 503, "no gate yet means closed");
  assert.equal(touched, false, "nothing is read before the gate passes");

  assert.equal((await makeHealthHandler(async () => "device", spy)(req)).status, 503);
});

test("the real route refuses a stranger, with or without the access work merged", async () => {
  const { GET } = await import("../app/api/health/route");
  const res = await GET(req);
  assert.ok([401, 403, 503].includes(res.status), String(res.status));
  assert.deepEqual(Object.keys(await res.json()), ["error"]);
});
