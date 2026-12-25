// Station Watch's own checks, for the parts of it the console kept.
import test from "node:test";
import assert from "node:assert/strict";
import { areas, allDistricts, councilKey, districtForCouncil, fireDangerRegionsForDistrict, fireWeatherAreasForDistrict } from "../lib/console/areas";
import { advancePlayback, ageDashboard, alertLabel, forecastDayAt, incidentDetail, incidentScrollDuration, incidentScrollPosition, sortIncidents, type Playback } from "../lib/console/display";
import { parseFireWeatherHtml } from "../lib/console/outlook";
import { distinctRadarFrames, stampInWindow } from "../lib/console/radar";
import { recolorRadarPixels } from "../lib/console/radar-colors";
import { geoToMapPercent, mapboxZoom, mapPixelToGeo, mapWorldWidth, radarImagePlacement } from "../lib/console/radar-geo";
import { parseHistoricalWindObservation, parseWindObservations, selectMapWindObservations, windObservationMaxAgeMinutes } from "../lib/console/wind";

test("every council belongs to one of the 44 districts", () => {
  assert.equal(areas.length, 7);
  assert.equal(allDistricts.length, 44);
  assert.equal(new Set(allDistricts.map(item => item.id)).size, 44);
  const councilOwners = new Map<string, string>();
  for (const district of allDistricts) for (const council of district.councils) {
    const key = councilKey(council);
    assert.ok(!councilOwners.has(key) || councilOwners.get(key) === district.id, `${council} belongs to multiple districts`);
    councilOwners.set(key, district.id);
  }
  for (const [council, district] of [
    ["Wingecarribee", "southern-highlands"],
    ["Carrathool", "mia"],
    ["Mid-Coast", "mid-coast"],
    ["Bathurst Regional", "chifley-lithgow"],
    ["The Hills Shire", "the-hills"],
    ["Snowy Monaro", "monaro"],
  ]) assert.equal(districtForCouncil(council)?.id, district);
  assert.equal(fireDangerRegionsForDistrict(allDistricts.find(item => item.id === "western-border")!, [{ name: "Far Western", councils: ["Broken Hill"] }]).length, 1);
  assert.deepEqual(fireWeatherAreasForDistrict(allDistricts.find(item => item.id === "southern-highlands")!), ["wollondilly", "wingecarribee"]);
});

test("playback, ordering and stale feeds", () => {
  const now = Date.parse("2026-10-27T02:00:00Z");
  const current = new Date(now).toISOString();
  const afternoonIssue = Date.parse("2026-10-27T05:30:00Z");
  const nextDayOnly = [{ date: "2026-10-28", rating: "High" }, { date: "2026-10-29", rating: "Moderate" }];
  assert.equal(forecastDayAt(nextDayOnly, afternoonIssue), undefined);
  assert.equal(forecastDayAt(nextDayOnly, afternoonIssue, 1), nextDayOnly[0], "tomorrow must remain available when the latest issue omits today");
  const feed = (data: unknown): any => ({ status: "live", updatedAt: current, data, source: "Test", url: "https://example.test" });
  const snapshot: any = { generatedAt: current, observation: feed({}), weatherForecast: feed([]), fireDanger: feed({ days: [] }), fireObservations: feed([{ observedAt: current }]), rfsIncidents: feed([]), rfsFireDanger: feed([{ today: "High", banToday: true }]) };
  assert.equal(ageDashboard(snapshot, now, false).rfsIncidents.status, "live");
  for (const key of ["observation", "weatherForecast", "fireDanger", "fireObservations", "rfsIncidents", "rfsFireDanger"]) assert.equal((ageDashboard(snapshot, now, true) as any)[key].status, "stale", key);
  assert.equal(ageDashboard(snapshot, now + 4 * 60_000, false).rfsIncidents.status, "stale");
  const mixed = { ...snapshot, fireObservations: feed([{ observedAt: current }, { observedAt: new Date(now - 60 * 60_000).toISOString() }]) };
  assert.equal(ageDashboard(mixed, now, false).fireObservations.status, "stale");
  const yesterday = { ...snapshot, rfsFireDanger: { ...snapshot.rfsFireDanger, updatedAt: "2026-10-26T12:00:00Z" } };
  assert.deepEqual(ageDashboard(yesterday, now, false).rfsFireDanger.data, []);
  assert.equal(ageDashboard(yesterday, now, false).rfsFireDanger.status, "unavailable");
  const incident = (id: string, level: string): any => ({ id, level, title: id, updatedAt: current });
  const rows = [incident("burn", "Planned Burn"), incident("advice", "Advice"), incident("watch", "Watch and Act"), incident("urgent", "Emergency Warning")];
  assert.deepEqual(sortIncidents(rows).map(row => row.id), ["urgent", "watch", "advice", "burn"]);
  assert.equal(rows[0].id, "burn", "sorting must not mutate the feed");
  assert.equal(alertLabel("watch"), "Watch and Act");
  assert.equal(incidentDetail({ title: "BOWRAL RD, MITTAGONG", location: "BOWRAL RD, MITTAGONG 2575", category: "Other", level: null, sizeHa: 0 } as any), "0 ha");
  assert.equal(incidentDetail({ title: "A", location: "A", category: "Other", level: null, sizeHa: null } as any), "");
  const paused: Playback = { screen: "district", page: 1, elapsed: 7, auto: false };
  assert.deepEqual(advancePlayback(paused, 3, 15), paused);
  let state: Playback = { screen: "district", page: 0, elapsed: 0, auto: true };
  for (let i = 0; i < 15; i++) state = advancePlayback(state, 3, 15);
  assert.deepEqual(state, { screen: "district", page: 1, elapsed: 0, auto: true });
  for (let i = 0; i < 30; i++) state = advancePlayback(state, 3, 15);
  assert.equal(state.screen, "weather", "all three incident pages must finish before weather");
  assert.deepEqual(advancePlayback({ ...paused, auto: true }, 3, 15), { ...paused, auto: true, elapsed: 8 });
  assert.equal(advancePlayback({ screen: "fire", page: 0, elapsed: 14, auto: true }, 1, 15).screen, "area");
  assert.equal(incidentScrollDuration(2, 15), 15);
  assert.equal(incidentScrollPosition(2, 8, 15), 0);
  assert.equal(incidentScrollDuration(3, 15), 15);
  assert.equal(incidentScrollPosition(3, 3, 15), 0);
  assert.equal(incidentScrollPosition(3, 12, 15), 1);
  assert.equal(incidentScrollDuration(4, 15), 18);
  assert.equal(incidentScrollPosition(4, 15, 18), 2);
  assert.equal(advancePlayback({ screen: "district", page: 0, elapsed: 17, auto: true }, 1, incidentScrollDuration(4, 15)).screen, "weather", "district scroll completes in one visit");
});

test("BoM's seven-day outlook", () => {
  const html = `<html><body>
    <p>IDN10026</p><h1>Fire Danger Ratings Days</h1>
    <p>Issued at 4:15 pm EDT on Sunday 25 October 2026.</p>
    <table><tr><th>District</th><th>Monday</th><th>Tuesday</th><th>Wednesday</th><th>Thursday</th><th>Friday</th><th>Saturday</th><th>Sunday</th></tr></table>
    <button>Greater Sydney Region MOD 18 MOD 17 HI 28 MOD 20 MOD 19 MOD 17 MOD 18</button>
    <button>Illawarra/Shoalhaven MOD 15 MOD 17 MOD 20 MOD 16 MOD 16 MOD 15 MOD 15</button>
    <div>Shellharbour NoR 7 NoR 7 NoR 9 NoR 8 NoR 8 NoR 8 NoR 8</div>
    <div>Wollondilly MOD 15 MOD 16 MOD 21 MOD 16 MOD 15 MOD 14 MOD 15</div>
    <div>Wingecarribee MOD 12 MOD 18 HI 27 MOD 15 MOD 16 MOD 14 MOD 13</div>
    <p>Note: On occasion Fire Danger Ratings may not adhere to FBI thresholds above due to agency discretion.</p>
  </body></html>`;

  const result = parseFireWeatherHtml(html);
  assert.equal(result.issuedAt, "2026-10-25T05:15:00.000Z");
  assert.equal(result.days.length, 7);
  assert.equal(result.days[0].date, "2026-10-26");
  assert.deepEqual(result.days[0].wollondilly, { rating: "Moderate", fbi: 15 });
  assert.deepEqual(result.days[1].wingecarribee, { rating: "Moderate", fbi: 18 });
  assert.deepEqual(result.days[2].wingecarribee, { rating: "High", fbi: 27 });
  assert.deepEqual(result.days[2].greaterSydney, { rating: "High", fbi: 28 });
  assert.deepEqual(result.days[6].illawarraShoalhaven, { rating: "Moderate", fbi: 15 });
  const discretionary = parseFireWeatherHtml(html.replace("Wollondilly MOD 15 MOD 16 MOD 21", "Wollondilly MOD 15 MOD 16 MOD 26"));
  assert.deepEqual(discretionary.days[2].wollondilly, { rating: "Moderate", fbi: 26 });
  assert.throws(() => parseFireWeatherHtml(html.replace("Wollondilly", "Other district")), /Wollondilly/);
  assert.equal(parseFireWeatherHtml(html.replace("Wingecarribee", "Other sub-area")).days[0].wingecarribee, null);
});

test("identical radar images share one place in the loop", () => {
  const frame = (minute: number, hash: string) => ({
    stamp: `2026103100${String(minute).padStart(2, "0")}`,
    observedAt: `2026-10-31T00:${String(minute).padStart(2, "0")}:00Z`,
    hash,
  });

  assert.deepEqual(
    distinctRadarFrames([frame(0, "a"), frame(10, "a"), frame(20, "b"), frame(30, "b")]).map(item => item.stamp),
    [frame(10, "a").stamp, frame(30, "b").stamp],
    "identical Xweather images should occupy one timeline position each",
  );
  assert.deepEqual(
    distinctRadarFrames([frame(10, "old"), frame(20, "b"), frame(10, "new")]).map(item => item.hash),
    ["new", "b"],
    "a refreshed image should replace the old image for the same requested time",
  );
});

test("radar colours", () => {
  const pixels = Uint8Array.from([
    30, 180, 70, 0,     // Transparent pixels stay transparent.
    30, 180, 70, 200,   // Light green source echo becomes blue.
    245, 215, 50, 255,  // Yellow remains in the middle of the scale.
    230, 45, 40, 255,   // Heavy rain remains red.
    160, 35, 175, 255,  // Extreme purple becomes near black.
  ]);
  recolorRadarPixels(pixels);
  assert.deepEqual([...pixels.slice(0, 4)], [30, 180, 70, 0]);
  assert.deepEqual([...pixels.slice(4, 8)], [59, 133, 233, 200]);
  assert.deepEqual([...pixels.slice(8, 12)], [250, 222, 93, 255]);
  assert.deepEqual([...pixels.slice(12, 16)], [239, 69, 75, 255]);
  assert.deepEqual([...pixels.slice(16, 20)], [30, 20, 28, 255]);
});

test("the map holds every station it should", () => {
  const picton = geoToMapPercent(-34.1693, 150.6115);
  const gerringong = geoToMapPercent(-34.746292, 150.8328033);
  const camden = geoToMapPercent(-34.04, 150.69);
  const highRange = geoToMapPercent(-34.33, 150.27);
  const newcastle = geoToMapPercent(-32.92, 151.80);
  const lithgowArea = geoToMapPercent(-33.43, 150.13);
  const bathurstAirport = geoToMapPercent(-33.41, 149.65);
  const orangeAirport = geoToMapPercent(-33.38, 149.13);
  const goulburnAirport = geoToMapPercent(-34.81, 149.73);
  const nowra = geoToMapPercent(-34.95, 150.54);
  assert.ok(picton.left > 35 && picton.left < 60 && picton.top > 50 && picton.top < 80, "Picton stays in the southern half of the regional view");
  assert.ok(gerringong.top > picton.top && gerringong.top < 95, "The Illawarra remains visible");
  for (const [name, point] of [["Camden", camden], ["High Range", highRange], ["Newcastle", newcastle], ["Lithgow area", lithgowArea], ["Bathurst Airport", bathurstAirport], ["Orange Airport", orangeAirport], ["Goulburn Airport", goulburnAirport], ["Nowra", nowra]] as const) {
    assert.ok(point.left >= 2 && point.left <= 98 && point.top >= 7 && point.top <= 94, `${name} is inside the wind observation map`);
  }
  assert.ok(mapPixelToGeo(0.5, 1).lat < -34.9 && mapPixelToGeo(0.5, 0).lat > -32.8);
  assert.equal(radarImagePlacement.width, 512 / mapWorldWidth * 100);
});

test("wind observations", () => {
  const xml = `<product><observations>
    <station bom-id="068192" description="Moss Vale AWS" lat="-34.52" lon="150.42">
      <period index="0" time-utc="2026-10-28T04:10:00Z"><level><element type="wind_spd_kmh">23</element><element type="wind_dir_deg">270</element><element type="gust_kmh">39</element></level></period>
      <period index="1" time-utc="2026-10-28T04:00:00Z"><level><element type="wind_spd_kmh">99</element></level></period>
    </station>
    <station bom-id="068193" description="Calm &amp; Clear" lat="-34.7" lon="150.3">
      <period index="0" time-utc="2026-10-28T04:10:00Z"><level><element type="wind_spd_kmh">0</element><element type="wind_dir">CALM</element></level></period>
    </station>
    <station bom-id="068194" description="No wind sensor" lat="-34.8" lon="150.1">
      <period index="0" time-utc="2026-10-28T04:10:00Z"><level><element type="air_temperature">20</element></level></period>
    </station>
    <station bom-id="073142" description="Cootamundra Airport" lat="-34.63" lon="148.04">
      <period index="0" time-utc="2026-10-28T03:00:00Z"><level><element type="wind_spd_kmh">7</element></level></period>
      <period index="1" time-utc="2026-10-28T04:00:00Z"><level><element type="wind_spd_kmh">11</element></level></period>
      <period index="2" time-utc="2026-10-28T04:10:00Z"><level><element type="air_temperature">20</element></level></period>
    </station>
  </observations></product>`;
  const sites = parseWindObservations(xml);
  assert.equal(sites.length, 3);
  assert.deepEqual([sites[0].name, sites[0].speedKmh, sites[0].gustKmh, sites[0].fromDegrees], ["Moss Vale AWS", 23, 39, 270]);
  assert.deepEqual([sites[1].name, sites[1].speedKmh, sites[1].gustKmh, sites[1].fromDegrees], ["Calm & Clear", 0, null, null]);
  assert.deepEqual([sites[2].observedAt, sites[2].speedKmh], ["2026-10-28T04:00:00.000Z", 11]);
  assert.equal(windObservationMaxAgeMinutes(sites[2]), 72 * 60);
  assert.equal(windObservationMaxAgeMinutes(sites[0]), 45);
  const historical = parseHistoricalWindObservation({ observations: { data: [
    { name: "Young Airport", lat: -34.25, lon: 148.25, aifstime_utc: "20261028040000", wind_spd_kmh: 13, gust_kmh: 20, wind_dir: "WSW" },
    { name: "Young Airport", lat: -34.25, lon: 148.25, aifstime_utc: "20261028050000", wind_spd_kmh: null },
    { name: "Young Airport", lat: -34.25, lon: 148.25, aifstime_utc: "20261028043000", wind_spd_kmh: 17, gust_kmh: null, wind_dir: "W" },
  ] } }, "073138");
  assert.deepEqual([historical?.observedAt, historical?.speedKmh, historical?.gustKmh, historical?.fromDegrees], ["2026-10-28T04:30:00.000Z", 17, null, 270]);
  assert.throws(() => parseWindObservations("<html>unavailable</html>"));
  const selected = selectMapWindObservations([
    { ...sites[0], id: "068262", name: "High Range AWS (Wanganderry)" },
    { ...sites[0], id: "068192", name: "Moss Vale AWS" },
    { ...sites[0], id: "068257", name: "Camden Airport AWS" },
    { ...sites[0], id: "070330", name: "Goulburn Airport AWS", lat: -34.81, lon: 149.73 },
    { ...sites[0], id: "073138", name: "Young Airport AWS", lat: -34.25, lon: 148.25 },
    { ...sites[0], id: "073142", name: "Cootamundra Airport AWS", lat: -34.63, lon: 148.04 },
    { ...sites[0], id: "068072", name: "Nowra RAN Air Station AWS", lat: -34.95, lon: 150.54 },
    { ...sites[0], id: "061055", name: "Newcastle Nobbys Signal Station AWS", lat: -32.92, lon: 151.80 },
    { ...sites[0], id: "061078", name: "Williamtown RAAF", lat: -32.79, lon: 151.84 },
    { ...sites[0], id: "061366", name: "Norah Head AWS", lat: -33.28, lon: 151.57 },
    { ...sites[0], id: "063226", name: "Lithgow (Cooerwull)", lat: -33.48, lon: 150.13 },
    { ...sites[0], id: "063308", name: "Marrangaroo (Defence)", lat: -33.43, lon: 150.13 },
    { ...sites[0], id: "063291", name: "Bathurst Airport AWS", lat: -33.41, lon: 149.65 },
    { ...sites[0], id: "063303", name: "Orange Airport AWS", lat: -33.38, lon: 149.13 },
    { ...sites[0], id: "067105", name: "Richmond RAAF", lat: -33.60, lon: 150.78 },
    { ...sites[0], id: "066000", name: "Sydney Harbour AWS" },
  ]);
  assert.deepEqual(selected.map(site => site.mapLabel), ["Camden", "High Range", "Moss Vale", "Goulburn Airport", "Young Airport", "Cootamundra Airport", "Nowra", "Lithgow area", "Bathurst Airport", "Orange Airport", "Newcastle"]);
});

test("Mapbox is zoomed to exactly the view the radar image covers", () => {
  // At zoom z Mapbox draws the world 512 * 2^z pixels wide; the image is zoom 8 of 256px tiles.
  assert.equal(mapboxZoom(1152), 7);
  assert.equal(mapboxZoom(576), 6);
});

test("only times inside the window are asked for upstream", () => {
  const now = Date.parse("2026-10-28T04:10:30Z");
  assert.equal(stampInWindow("20261028041000", 14, now, 40 * 60_000), true);
  assert.equal(stampInWindow("202610280410", 12, now, 40 * 60_000), true);
  for (const bad of ["", "20261028031000", "20261028042000", "2026102804100x", "202610280410", "20269928041000"]) {
    assert.equal(stampInWindow(bad, 14, now, 40 * 60_000), false, bad);
  }
});
