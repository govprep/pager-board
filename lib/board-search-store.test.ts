import test from "node:test";
import assert from "node:assert/strict";
import type { PGlite } from "@electric-sql/pglite";
import { SignJWT } from "jose";
import { makeTestDb } from "../test/pglite";
import { postgrest } from "../test/postgrest";

// The server half of board search and the one-job lookup, against real SQL.

const SECRET = "board-search-test-secret-0123456789abcdef";
process.env.NEXT_PUBLIC_SUPABASE_URL = "http://postgrest.test";
process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role";
process.env.SUPABASE_JWT_SECRET = SECRET;

const START = Date.parse("2026-12-01T00:00:00Z");
type Seed = { no: string; unit: string; type?: string; location?: string; raw?: string; minute?: number };

async function seed(db: PGlite, rows: Seed[]) {
  for (let i = 0; i < rows.length; i += 500) {
    const values = rows.slice(i, i + 500).map((r, n) => {
      const at = new Date(START + (r.minute ?? i + n) * 60_000).toISOString();
      return [`${r.no}-${r.unit}`, r.no, r.type ?? "AFA", r.unit, r.location ?? "", at, r.raw ?? ""]
        .map((v) => `'${v.replace(/'/g, "''")}'`).join(",");
    });
    await db.exec(`insert into incidents (id, incident_no, type, unit, location, received_at, raw) values (${values.join("),(")})`);
  }
}

test("board search and single-job lookup", async (t) => {
  const db = await makeTestDb();
  const api = postgrest(db);
  const realFetch = globalThis.fetch;
  globalThis.fetch = api.fetch as typeof fetch;
  t.after(async () => { globalThis.fetch = realFetch; await db.close(); });
  const { listIncidents, searchIncidents, incidentRows } = await import("./store");
  const { GET } = await import("../app/api/incidents/route");
  const reset = async (rows: Seed[]) => {
    await db.exec("delete from incidents");
    await seed(db, rows);
    api.requests.length = 0;
  };
  const units = (rows: { unit: string }[]) => rows.map((r) => r.unit).sort();

  await t.test("searching a unit returns every other unit on its job", async () => {
    await reset([
      { no: "26-100", unit: "STSUTTO" }, { no: "26-100", unit: "STGUNDA" }, { no: "26-100", unit: "STYASS" },
      { no: "26-200", unit: "STCOOMA" },
    ]);
    const found = await searchIncidents("stsutto", 500);
    assert.deepEqual(units(found.incidents), ["STGUNDA", "STSUTTO", "STYASS"]);
    assert.equal(found.capped, false);
    // Newest first, like every other page.
    assert.deepEqual(found.incidents.map((i) => i.unit), ["STYASS", "STGUNDA", "STSUTTO"]);
  });

  await t.test("an address is found the way the board displays it", async () => {
    await reset([
      { no: "26-1", unit: "A1", location: "1 TEST ST,SUTTON,YASS VALLEY (NSW),2620" },
      { no: "26-2", unit: "B1", location: "2 OTHER RD, SUTTON, YASS VALLEY (NSW), 2620" },
    ]);
    for (const q of ["sutton, yass valley", "SUTTON,YASS VALLEY (NSW)"]) {
      assert.deepEqual(units((await searchIncidents(q, 500)).incidents), ["A1", "B1"], q);
    }
    assert.deepEqual(units((await searchIncidents("1 test st sutton", 500)).incidents), ["A1"]);
  });

  await t.test("wildcards and filter punctuation are matched literally", async () => {
    await reset([{ no: "26-1", unit: "A1", raw: "100% (a,b)" }, { no: "26-2", unit: "B1", raw: "plain" }]);
    for (const q of ["100%", "%", "(a,b)"]) assert.deepEqual(units((await searchIncidents(q, 500)).incidents), ["A1"], q);
    assert.deepEqual((await searchIncidents('x"),incident_no.neq.("', 500)).incidents, []);
  });

  await t.test("blank incident numbers never pull each other in", async () => {
    await reset([{ no: "", unit: "NEEDLE" }, { no: "", unit: "HAY1" }, { no: " ", unit: "HAY2" }]);
    assert.deepEqual(units((await searchIncidents("needle", 500)).incidents), ["NEEDLE"]);
    assert.equal(api.requests.length, 1);
  });

  await t.test("the cap counts matching rows, and says when it cut anything", async () => {
    await reset(Array.from({ length: 6 }, (_, n) => [
      { no: `26-${n}`, unit: `HIT${n}`, minute: n * 2 }, { no: `26-${n}`, unit: `OTHER${n}`, minute: n * 2 + 1 },
    ]).flat());
    const cut = await searchIncidents("hit", 5);
    assert.equal(cut.capped, true);
    // The newest five jobs, each whole.
    assert.equal(cut.incidents.length, 10);
    assert.ok(!cut.incidents.some((i) => i.incidentNo === "26-0"));
    assert.equal((await searchIncidents("hit", 6)).capped, false);
  });

  await t.test("siblings are batched and read past the API's silent row ceiling", async () => {
    // Two batches of jobs, the first of them alone more than one response carries.
    await reset(Array.from({ length: 110 }, (_, n) =>
      Array.from({ length: 11 }, (_, u) => ({ no: `26-${1000 + n}`, unit: u ? `S${u}` : "NEEDLE", minute: n })),
    ).flat());
    const { incidents, capped } = await searchIncidents("needle", 500);
    assert.equal(incidents.length, 1210);
    assert.equal(capped, false);
    // The matches, two pages of the first batch, one of the second.
    assert.equal(api.requests.length, 4);
  });

  await t.test("a blocked incident stays blocked on every path", async () => {
    await reset([{ no: "26-131793", unit: "BAD1" }, { no: "26-131793", unit: "BAD2" }, { no: "26-9", unit: "GOOD" }]);
    assert.deepEqual(units(await listIncidents(200)), ["GOOD"]);
    assert.deepEqual((await searchIncidents("bad", 500)).incidents, []);
    assert.deepEqual(await incidentRows("26-131793"), []);
    assert.deepEqual(await incidentRows(" 26-131793 "), []);
  });

  await t.test("GET ?incidentNo= returns every row of one job, exactly", async () => {
    await reset([
      { no: "26-100", unit: "A" }, { no: "26-100", unit: "B" }, { no: "26-1001", unit: "C" }, { no: "", unit: "D" },
    ]);
    const token = await new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "HS256" })
      .setSubject("11111111-1111-4111-8111-111111111111").setAudience("authenticated")
      .setIssuedAt().setExpirationTime("1h").sign(new TextEncoder().encode(SECRET));
    const get = async (qs: string, auth = true) => {
      const res = await GET(new Request(`http://localhost/api/incidents?${qs}`, {
        headers: auth ? { Authorization: `Bearer ${token}` } : {},
      }));
      return { status: res.status, body: await res.json() };
    };
    assert.deepEqual(units((await get("incidentNo=26-100")).body.incidents), ["A", "B"]);
    // Gone is an answer, not a failure: the board tells the two apart.
    assert.deepEqual(await get("incidentNo=26-404"), { status: 200, body: { incidents: [] } });
    for (const bad of ["incidentNo=", "incidentNo=%20", "incidentNo=nodigits", "incidentNo=26-1%2026-2", `incidentNo=${"1".repeat(65)}`]) {
      assert.equal((await get(bad)).status, 400, bad);
    }
    assert.equal((await get("incidentNo=26-100", false)).status, 401);
    const search = await get("q=c&limit=500");
    assert.deepEqual([search.status, search.body.capped], [200, false]);
  });
});
