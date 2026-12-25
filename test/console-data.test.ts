// The console's own parts: who may read it, how fresh it is, what the feeder keeps.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";

process.env.NEXT_PUBLIC_SUPABASE_URL = "http://127.0.0.1:1";
process.env.SUPABASE_SERVICE_ROLE_KEY = "local-test-service-key";
process.env.SUPABASE_JWT_SECRET = "local-only-test-secret-32-characters-minimum";
process.env.BOM_USER = "user";
process.env.BOM_PASS = "pass";

import { allDistricts } from "../lib/console/areas";
import { cached } from "../lib/console/cache";
import { FLASH_HISTORY_MS, mergeFlashes, parseFlashes } from "../lib/console/lightning";
import { mergeOutlook, parseStoredOutlook, retainedDay } from "../lib/console/outlook";
import { districtRating, incidentsIn, outlookDay } from "../lib/console/ratings";
import { restOfDay } from "../lib/console/rest-of-day";
import { readSettings, writeSettings } from "../lib/console/settings";
import { advancePlayback, type Playback } from "../lib/console/display";
import { rfsTime } from "../lib/console/rfs-time";
import type { DashboardData, FireWeatherDay, FireWeatherRating } from "../lib/console/types";
import { publishFireOutlook } from "../feeder/fire-outlook";

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const cell = (fbi: number, rating: FireWeatherRating = "Moderate") => ({ rating, fbi });
const day = (date: string, fbi: number, rating?: FireWeatherRating): FireWeatherDay =>
  ({ date, wollondilly: cell(fbi, rating), wingecarribee: cell(fbi - 2, rating), greaterSydney: cell(18), illawarraShoalhaven: cell(17) });
const AFTERNOON = Date.parse("2026-10-27T06:00:00Z");
const morning = { issuedAt: "2026-10-26T19:05:00Z", days: [day("2026-10-27", 17), day("2026-10-28", 20)] };
const afternoon = { issuedAt: "2026-10-27T05:15:00Z", days: [day("2026-10-28", 29, "High"), day("2026-10-29", 15)] };

test("every console route turns away a request with no token, or a bad one, before fetching anything", async () => {
  let asked = 0;
  globalThis.fetch = async () => { asked++; throw new Error("no network in tests"); };
  const routes = await Promise.all([
    import("../app/api/console/dashboard/route"), import("../app/api/console/lightning/route"), import("../app/api/console/wind/route"),
    import("../app/api/console/radar/route"), import("../app/api/console/radar/frame/route"), import("../app/api/console/radar/xweather/route"),
  ]);
  for (const { GET } of routes) {
    for (const headers of [{}, { Authorization: "Bearer not-a-token" }] as Record<string, string>[]) {
      const res = await GET(new Request("http://localhost/api/console", { headers }));
      assert.equal(res.status, 401);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
    }
  }
  assert.equal(asked, 0);
});

test("a cached load is shared while it runs, never served past its time, and not kept if it fails", async () => {
  let clock = 0, loads = 0, fail = false;
  const get = cached(async () => { loads++; if (fail) throw new Error("down"); return loads; }, () => 100, () => clock);
  assert.deepEqual(await Promise.all([get(), get()]), [1, 1]);
  clock = 99;
  assert.equal(await get(), 1);
  clock = 5_000;
  assert.equal(await get(), 2, "an old value is never handed out first");
  clock = 10_000; fail = true;
  await assert.rejects(get(), /down/);
  fail = false;
  assert.equal(await get(), 4);
});

test("an afternoon issue keeps today's last rating, until midnight or it is too old", () => {
  const entries = mergeOutlook(mergeOutlook([], morning, AFTERNOON), afternoon, AFTERNOON);
  assert.equal(retainedDay(entries, AFTERNOON)?.wollondilly.fbi, 17);
  assert.equal(retainedDay(entries, AFTERNOON, 1)?.wollondilly.fbi, 29, "tomorrow is from the newer issue");
  const midnight = Date.parse("2026-10-27T13:05:00Z");
  const rolled = mergeOutlook(entries, afternoon, midnight);
  assert.deepEqual(rolled.map((entry) => entry.day.date), ["2026-10-28", "2026-10-29"]);
  assert.equal(retainedDay(rolled, midnight)?.wollondilly.fbi, 29);
  assert.equal(retainedDay(rolled, Date.parse("2026-10-29T07:00:00Z")), undefined);
});

test("the feeder publishes the outlook, building on the one before", async () => {
  let object: string | null = null;
  const db: any = { storage: { from: () => ({
    download: async () => object ? { data: new Blob([object]), error: null } : { data: null, error: new Error("not found") },
    upload: async (_name: string, body: Buffer) => { object = body.toString(); return { error: null }; },
  }) } };
  const row = (name: string, days: string) => `<p>${name} ${days}</p>`;
  const page = (issued: string, first: string, days: string) => (async (_url: unknown, init?: RequestInit) => {
    assert.equal(new Headers(init?.headers).get("authorization"), `Basic ${btoa("user:pass")}`);
    return new Response(`IDN10026 Fire Danger Ratings Days <p>Issued at ${issued} 2026</p> District ${first} ${
      ["Wollondilly", "Wingecarribee", "Greater Sydney Region", "Illawarra/Shoalhaven"].map((name) => row(name, days)).join("")}`);
  }) as typeof fetch;
  const seven = (fbi: number) => Array(7).fill(`MOD ${fbi}`).join(" ");
  await publishFireOutlook(db, page("5:05 am EDT on Tuesday 27 October", "Tuesday", seven(17)), AFTERNOON);
  object = object!;
  await publishFireOutlook(db, page("4:15 pm EDT on Tuesday 27 October", "Wednesday", seven(22)), AFTERNOON);
  const stored = parseStoredOutlook(JSON.parse(object));
  assert.equal(stored?.forecast.days[0].date, "2026-10-28");
  assert.equal(retainedDay(stored!.entries, AFTERNOON)?.wollondilly.fbi, 17);
  assert.equal(retainedDay(stored!.entries, AFTERNOON, 1)?.wollondilly.fbi, 22);
  object = "not json";
  await publishFireOutlook(db, page("4:15 pm EDT on Tuesday 27 October", "Wednesday", seven(22)), AFTERNOON);
  assert.ok(parseStoredOutlook(JSON.parse(object)), "a damaged object is replaced");
  for (const bad of [null, {}, { ...stored, entries: [{}] }, { ...stored, fetchedAt: "x" }]) assert.equal(parseStoredOutlook(bad), null);
});

test("a district shows what was declared, or says the ban status is unknown", () => {
  const feed = (data: unknown): any => ({ status: "live", updatedAt: null, source: "", url: "", data });
  const highlands = allDistricts.find((item) => item.id === "southern-highlands")!;
  const region = (councils: string[], today: FireWeatherRating, banToday: boolean) => ({ name: "", councils, today, tomorrow: "Moderate", banToday, banTomorrow: false });
  const data = (declared: unknown[]) => ({
    rfsFireDanger: feed(declared), fireDanger: feed({ ...afternoon, entries: mergeOutlook(mergeOutlook([], morning, AFTERNOON), afternoon, AFTERNOON) }),
  }) as DashboardData;
  const two = data([region(["Wingecarribee"], "High", false), region(["Wollondilly"], "Extreme", true)]);
  assert.deepEqual(districtRating(highlands, two, AFTERNOON), { rating: "Extreme", ban: true, stale: false, source: "NSW RFS" });
  assert.equal(districtRating(highlands, two, AFTERNOON, 1)?.ban, false);
  const fallback = districtRating(highlands, data([]), AFTERNOON);
  assert.deepEqual([fallback?.rating, fallback?.ban, fallback?.stale], ["Moderate", undefined, true]);
  assert.deepEqual([outlookDay(data([]), AFTERNOON)?.retained, outlookDay(data([]), AFTERNOON, 1)?.retained], [true, false]);
  assert.equal(districtRating(allDistricts.find((item) => item.id === "monaro")!, data([]), AFTERNOON), null);
});

test("lightning: quiet is not a fault, a refusal is, and flashes last half an hour", () => {
  const now = Date.parse("2026-10-28T04:10:00Z");
  const flash = (id: string, ago: number) => ({ id, loc: { lat: -34, long: 150 }, ob: { dateTimeISO: new Date(now - ago).toISOString() } });
  assert.deepEqual(parseFlashes({ success: true, error: { code: "warn_no_data" }, response: [] }, now), []);
  assert.throws(() => parseFlashes({ success: false, error: { code: "invalid_client" }, response: [] }, now));
  const found = parseFlashes({ success: true, response: [flash("a", 60_000), flash("old", 60 * 60_000), { id: "b" }] }, now);
  assert.deepEqual(found.map((item) => item.id), ["a"]);
  assert.equal(mergeFlashes(found, found, now).length, 1);
  assert.equal(mergeFlashes(found, [], now + FLASH_HISTORY_MS).length, 0);
});

test("RFS publish times are read day first, in UTC", () => {
  assert.equal(rfsTime("24/12/2026 8:57:00 PM"), "2026-12-24T20:57:00.000Z");
  assert.equal(rfsTime("5/02/2026 12:04:00 AM"), "2026-02-05T00:04:00.000Z");
  assert.equal(rfsTime("5/02/2026 12:04:00 PM"), "2026-02-05T12:04:00.000Z");
  for (const bad of ["", "2026-12-24", "24/13/2026 8:57:00 PM"]) assert.equal(rfsTime(bad), null);
});

test("the rest of today runs from this hour to midnight in Sydney", () => {
  const point = (time: string, temperature: number, rain: number | null = 1) =>
    ({ time, temperature, humidity: 100 - temperature, windKmh: temperature, gustKmh: null, windDirection: 180, rain });
  const now = Date.parse("2026-10-28T10:30:00Z"); // 21:30 in Sydney
  const rest = restOfDay([
    point("2026-10-28T09:00:00Z", 35), point("2026-10-28T10:00:00Z", 22), point("2026-10-28T11:00:00Z", 24),
    point("2026-10-28T12:00:00Z", 21), point("2026-10-28T13:00:00Z", 40), point("2026-10-28T14:00:00Z", 41),
  ], now);
  assert.deepEqual([rest.high?.value, rest.high?.time, rest.humidityLow?.value, rest.gust], [24, "2026-10-28T11:00:00Z", 76, null]);
  assert.equal(rest.rain, 3, "the hours ending 22:00, 23:00 and midnight");
  assert.equal(restOfDay([point("2026-10-28T11:00:00Z", 24, null)], now).rain, null, "a gap is not zero");
  assert.deepEqual(restOfDay([], now), { high: null, humidityLow: null, wind: null, gust: null, rain: null });
});

test("an incident in a council two districts share is shown in both", () => {
  const shownIn = (councilArea: string) => allDistricts.filter((item) => incidentsIn(item, [{ councilArea } as any]).length).map((item) => item.id);
  assert.deepEqual(shownIn("Murrumbidgee").sort(), ["mia", "mid-murray"]);
  assert.deepEqual(shownIn("Wollondilly"), ["southern-highlands"]);
  assert.deepEqual(shownIn("Randwick"), []);
});

test("a page of districts chosen by hand is remembered, and the only one the rotation stops at", () => {
  const chosen = readSettings("?area=greater-sydney&page=2&seconds=10&auto=1", "", false);
  assert.equal(chosen.pinned, 1);
  const saved = writeSettings(chosen).toString();
  assert.deepEqual(readSettings("", saved, true), chosen, "opened from the board's button");
  assert.equal(readSettings("?area=hunter", saved, false).pinned, null, "another area's page means nothing here");
  assert.equal(readSettings("?auto=0", saved, false).pinned, 1);
  for (const page of ["0", "3", "1.5", "x", ""]) assert.equal(readSettings(`?area=greater-sydney&page=${page}`, "", false).pinned, null, page);
  // One stop: the area screen gives way to the next one after a single page.
  let state: Playback = { screen: "area", page: 0, elapsed: 0, auto: true };
  for (let i = 0; i < 10; i++) state = advancePlayback(state, 1, 10);
  assert.equal(state.screen, "district");
});
