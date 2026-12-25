// A fire callout must not wait on the Bureau of Meteorology. Fast, slow, failing
// and hung lookups, and what a late answer may and may not touch. BOM is faked
// throughout; no request leaves the process.
//
// Run: npm test

import test, { before, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { attachFireWeather, attachFireWeatherWithin, upsertIncidentRows } from "../lib/fbi";
import type { IncidentRow } from "../lib/incident-merge";
import { captureSends, makeMemoryDb, type Row, type TestDb } from "./push-testkit";
import { flushPushes, pushPending } from "./push";
import { makeWriter } from "./poster";

let t: TestDb;
before(async () => { t = await makeMemoryDb(); });
beforeEach(() => t.reset());

const FIGURE = {
  primary_fbi: 23, secondary_fbi: 7, fbi_station: "GOSFORD AWS", fbi_distance_km: 12.4,
  fbi_observed_at: "2026-12-25T00:00:00.000Z", fbi_computed_at: "2026-12-25T00:01:00.000Z", fbi_observation: { tempC: 31 },
};
const NO_FIGURE = Object.fromEntries(Object.keys(FIGURE).map((k) => [k, null]));
const fire = (over: Row = {}): IncidentRow => ({
  id: "26-000009-BLGWDN1", incident_no: "26-000009", type: "Bush Fire", unit: "BLGWDN1", raw: "r",
  location: "SOMEWHERE RD,WYONG", coords: { lat: -33.28, lng: 151.42 }, received_at: new Date().toISOString(), ...over,
});

type Attach = typeof attachFireWeather;
/** Behaves like attachFireWeather: writes on the rows it is given, once `gate` opens. */
const lookup = (figure: Row = FIGURE, gate: Promise<unknown> = Promise.resolve()) =>
  (async (_db: unknown, rows: IncidentRow[]) => {
    await gate;
    for (const r of rows) Object.assign(r, r.coords ? figure : NO_FIGURE);
    return rows;
  }) as unknown as Attach;
function gate() {
  let open!: () => void;
  return { opened: new Promise<void>((r) => { open = r; }), open: () => open() };
}
const stored = async (id = "26-000009-BLGWDN1") => (await t.rows("incidents", { id }))[0];

/** What poster.ts does with a batch; returns `finish` already told what was stored. */
async function store(rows: IncidentRow[], attach: Attach, waitMs = 20) {
  const db = t.client();
  const fw = await attachFireWeatherWithin(db, rows, { waitMs, attach });
  const { data, error } = await upsertIncidentRows(db, fw.rows);
  assert.equal(error, null);
  return () => fw.finish(data.map((r) => r.id));
}

test("fast: the figure is on the row from the start, and nothing is written later", async () => {
  const db = t.client((what) => { assert.notEqual(what, "update incidents"); });
  const { rows, finish } = await attachFireWeatherWithin(db, [fire()], { attach: lookup() });
  assert.equal(rows[0].primary_fbi, 23);
  await finish([rows[0].id]);
});

test("slow: stored without it, then only the fbi_* columns are filled in", async () => {
  const g = gate();
  const finish = await store([fire()], lookup(FIGURE, g.opened));
  assert.equal((await stored()).primary_fbi, null);
  // The row moves on while BOM is thinking.
  await t.update("incidents", {}, { location: "A FULLER ADDRESS,WYONG", stopped_at: "2026-12-25T00:02:00.000Z", pushed_at: "2026-12-25T00:00:30.000Z" });
  const before = await stored();
  g.open();
  await finish();
  assert.deepEqual(await stored(), { ...before, ...FIGURE });
});

test("late answers respect a figure already there, and a job since re-typed", async () => {
  const g = gate();
  const finish = await store([fire(), fire({ id: "26-000009-B" }), fire({ id: "26-000009-C" })], lookup(FIGURE, g.opened));
  await t.update("incidents", { id: "26-000009-BLGWDN1" }, { primary_fbi: 50, fbi_station: "NEWER AWS" });
  await t.update("incidents", { id: "26-000009-B" }, { type: "Structure fire" });
  g.open();
  await finish();
  assert.deepEqual([(await stored()).primary_fbi, (await stored()).fbi_station], [50, "NEWER AWS"]);
  assert.equal((await stored("26-000009-B")).primary_fbi, null);
  assert.equal((await stored("26-000009-C")).primary_fbi, 23, "the rest of the batch is still filled in");
});

test("a later copy of the row never wipes the figure, whether its own lookup is slow, empty or failing", async () => {
  await (await store([fire()], lookup()))();
  const failing = (async () => { throw new Error("BOM down"); }) as unknown as Attach;
  for (const attach of [lookup(FIGURE, new Promise(() => {})), lookup(NO_FIGURE), failing]) {
    await store([fire({ location: "REPAGED" })], attach);
    assert.deepEqual([(await stored()).primary_fbi, (await stored()).location], [23, "REPAGED"]);
  }
});

test("a mixed batch keeps each row's shape: no figure is nulled by its neighbour", async () => {
  await (await store([fire()], lookup()))();
  const mixed = (async (_db: unknown, rows: IncidentRow[]) => {
    Object.assign(rows[0], NO_FIGURE); // qualifies, but no answer for it
    Object.assign(rows[1], NO_FIGURE); // doesn't qualify
    return rows;
  }) as unknown as Attach;
  await store([fire(), fire({ id: "26-000010-A", incident_no: "26-000010", type: "AFA", coords: null })], mixed);
  assert.equal((await stored()).primary_fbi, 23);
  assert.equal((await stored("26-000010-A")).primary_fbi, null);
});

test("failing: stored without it, and nothing is left to reject", async (ctx) => {
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown) => { unhandled.push(e); };
  process.on("unhandledRejection", onUnhandled);
  ctx.after(() => { process.off("unhandledRejection", onUnhandled); });
  const fail = (after: Promise<unknown>) => (async () => { await after; throw new Error("BOM down"); }) as unknown as Attach;

  await (await store([fire()], fail(Promise.resolve())))();
  const g = gate();
  const finish = await store([fire({ id: "26-000011-A" })], fail(g.opened)); // fails after we stopped waiting
  g.open();
  await finish();
  // And when nobody calls finish at all, as when the upsert itself failed.
  const abandoned = gate();
  await attachFireWeatherWithin(t.client(), [fire()], { waitMs: 5, attach: fail(abandoned.opened) });
  abandoned.open();
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(unhandled, []);
  assert.equal((await stored("26-000011-A")).primary_fbi, null);
});

test("hung: the wait is bounded", async () => {
  const started = Date.now();
  await store([fire()], lookup(FIGURE, new Promise(() => {})), 50);
  assert.ok(Date.now() - started < 1_000);
  assert.ok(await stored());
});

test("the late figure doesn't ring anyone a second time", async () => {
  await t.device("phone");
  const sent = captureSends();
  const db = t.client();
  const g = gate();
  const finish = await store([fire()], lookup(FIGURE, g.opened));
  await pushPending(db, [{ id: "26-000009-BLGWDN1", incident_no: "26-000009" }]);
  await flushPushes(db);
  g.open();
  await finish();
  await pushPending(db, [{ id: "26-000009-BLGWDN1", incident_no: "26-000009" }]); // any later copy
  await flushPushes(db);
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0].body, /FBI/);
});

test("the whole path with BOM hanging: the page is stored in under 2s, and both brigades' rows are filled in after", async (ctx) => {
  process.env.BOM_USER = "u";
  process.env.BOM_PASS = "p";
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://db.test";
  process.env.SUPABASE_SERVICE_ROLE_KEY = "key";
  const bom = gate();
  let bomCalls = 0;
  const upserts: Row[] = [];
  const patches: Array<{ url: URL; body: Row }> = [];
  const realFetch = globalThis.fetch;
  ctx.after(() => { globalThis.fetch = realFetch; });
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(typeof input === "string" ? input : input.url ?? String(input));
    if (url.host !== "db.test") {
      bomCalls++;
      await bom.opened;
      return new Response(JSON.stringify({ data: [{
        station_info: { station_name: "GOSFORD AWS", latitude: -33.42, longitude: 151.34, primary_fbm: "Forest", secondary_fbm: "Shrubland" },
        observation_data: { primary_fbi: 23, secondary_fbi: 7, seconds_since_epoch: 1_757_000_000 },
      }] }), { status: 200 });
    }
    const body = init.body ? JSON.parse(init.body) : null;
    let reply: Row[] = [];
    if (url.pathname.endsWith("/incidents") && init.method === "POST") { upserts.push(...body); reply = body; }
    if (init.method === "PATCH" && "primary_fbi" in body) patches.push({ url, body });
    return new Response(JSON.stringify(reply), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  const { post } = makeWriter({ deliverPushes: false });
  const page = (unit: string) => post([{ raw: `${unit} - 26-000012 - Bush Fire - FIRECALL - SOMEWHERE RD,WYONG,CENTRAL COAST (NSW),2259 - [151.42,-33.28]` }], "test");
  const started = Date.now();
  await Promise.all([page("BLGWDN1"), page("BLGWDN2")]);
  assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started}ms`);
  assert.equal(upserts.length, 2);
  assert.ok(upserts.every((r) => !("primary_fbi" in r)), "no fbi keys, so nothing stored is overwritten");

  bom.open();
  for (let i = 0; i < 200 && patches.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(bomCalls, 1, "the second brigade's page joined the first's lookup");
  assert.equal(patches.length, 2);
  for (const p of patches) {
    assert.deepEqual(Object.keys(p.body).sort(), Object.keys(FIGURE).sort());
    assert.equal(p.body.primary_fbi, 23);
    assert.equal(p.url.searchParams.get("primary_fbi"), "is.null");
    assert.equal(p.url.searchParams.get("type"), "eq.Bush Fire");
  }
});
