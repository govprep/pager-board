import test from "node:test";
import assert from "node:assert/strict";
import type { Incident } from "../lib/types";
import { DEFAULT_PREFS, type AlertPrefs } from "../lib/alert-prefs";
import { mergeEntries } from "../lib/entries";
import {
  NO_FILTERS, arrivalMessage, emptyReason, hasAreas, hiddenNote, rowsByJob, selectJobs, type BoardFilters,
} from "../components/board/board-view";
import { filterJobs, indexJobs } from "../components/board/job-search";

const NOW = Date.parse("2026-12-25T02:00:00Z");
function rfs(no: string, unit: string, over: Partial<Incident> = {}): Incident {
  return {
    id: `${no}-${unit}`, incidentNo: no, type: "Grass fire", unit, location: "10 NORTH ST,SUTTON,YASS VALLEY (NSW),2620",
    coords: null, receivedAt: "2026-12-25T01:50:00Z", fields: {}, raw: `2 ${unit} - ${no} - Grass fire`,
    stoppedAt: null, fireWeather: null, ...over,
  };
}
const frnsw = (no: string, station: string, over: Partial<Incident> = {}) =>
  rfs(no, `${station} STATION`, { type: "AFA", location: "", raw: `FRINC TYPE: AFA TURNOUT: ${station} INC: ${no}`, ...over });
const mine = (over: Partial<AlertPrefs>): AlertPrefs => ({ ...DEFAULT_PREFS, alertAll: false, ...over });
const select = (rows: Incident[], areas: AlertPrefs | null, filters: BoardFilters = NO_FILTERS) =>
  selectJobs(mergeEntries(rows), rowsByJob(rows), areas, filters);
const keys = (list: { key: string }[]) => list.map((e) => e.key);

test("All shows everything, whatever this device's areas are", () => {
  const { shown, outside, filtered } = select([rfs("26-1", "A1"), frnsw("900", "428")], null);
  assert.deepEqual([keys(shown), outside, filtered], [["26-1", "900"], [], []]);
});

test("My areas follows the alert rules: LGA for RFS, station for FRNSW, either will do", () => {
  const rows = [
    rfs("26-1", "A1"), rfs("26-2", "B1", { location: "1 X ST,BOWRAL,WINGECARRIBEE (NSW),2576" }),
    frnsw("900", "428"), frnsw("901", "66"),
  ];
  const { shown, outside } = select(rows, mine({ lgas: ["Yass Valley Council"], stations: ["0428"] }));
  assert.deepEqual(keys(shown), ["26-1", "900"]);
  assert.deepEqual(keys(outside), ["26-2", "901"]);
});

test("a job is mine if any one of its pages is, not only the one the board draws", () => {
  const rows = [
    rfs("26-1", "A1", { location: "1 LONGER STREET NAME,BOWRAL,WINGECARRIBEE (NSW),2576" }),
    rfs("26-1", "B1"),
    frnsw("900", "428"), frnsw("900", "66"),
  ];
  assert.deepEqual(keys(select(rows, mine({ lgas: ["YASS VALLEY"], stations: ["66"] })).shown), ["26-1", "900"]);
});

test("alerts for everything, or an empty list, is not a choice of areas", () => {
  assert.equal(hasAreas(null), false);
  assert.equal(hasAreas(DEFAULT_PREFS), false);
  assert.equal(hasAreas({ ...DEFAULT_PREFS, lgas: ["YASS VALLEY"] }), false);
  assert.equal(hasAreas(mine({})), false);
  assert.equal(hasAreas(mine({ stations: ["428"] })), true);
});

test("filters: agency, and stood down only when every resource is", () => {
  const rows = [
    rfs("26-1", "A1", { stoppedAt: "x" }), rfs("26-1", "B1"),
    rfs("26-2", "A1", { stoppedAt: "x" }), frnsw("900", "428"), rfs("26-3", ""),
  ];
  assert.deepEqual(keys(select(rows, null, { agency: "frnsw", hideStoodDown: false }).shown), ["900"]);
  assert.deepEqual(keys(select(rows, null, { agency: "other", hideStoodDown: false }).shown), ["26-1", "26-2", "26-3"]);
  assert.deepEqual(keys(select(rows, null, { agency: "any", hideStoodDown: true }).filtered), ["26-2"]);
});

test("hidden jobs are counted: recent ones normally, every match while searching", () => {
  const rows = [
    rfs("26-1", "A1"), frnsw("900", "1"), frnsw("901", "2"), frnsw("902", "3", { receivedAt: "2026-12-24T20:00:00Z" }),
  ];
  const areas = mine({ lgas: ["YASS VALLEY"] });
  assert.equal(hiddenNote(select(rows, areas), false, NOW), "2 more outside your areas in the last hour");
  assert.equal(hiddenNote(select(rows, areas), true, NOW), "3 more outside your areas");
  assert.equal(hiddenNote(select(rows, null), false, NOW), "");
  // Outside comes first, so a job is only ever counted once.
  assert.equal(
    hiddenNote(select(rows, areas, { agency: "frnsw", hideStoodDown: false }), false, NOW),
    "2 more outside your areas, 1 more hidden by filters in the last hour",
  );
});

test("an empty board says why", () => {
  const areas = mine({ lgas: ["NOWHERE"] });
  const rows = [rfs("26-1", "A1")];
  const base = { search: "", areas: true, filters: NO_FILTERS, since: "14:05" };
  assert.equal(emptyReason({ ...base, selection: select(rows, areas) }), "No jobs in your areas since 14:05. 1 job hidden.");
  assert.equal(emptyReason({ ...base, search: "sutton", selection: select(rows, areas) }), "Nothing matching “sutton” in your areas. 1 job hidden.");
  const filters: BoardFilters = { agency: "frnsw", hideStoodDown: false };
  assert.equal(emptyReason({ ...base, areas: false, filters, selection: select(rows, null, filters) }), "No jobs with these filters since 14:05. 1 job hidden.");
  assert.equal(emptyReason({ ...base, selection: select([], areas) }), "No incidents.");
  assert.equal(emptyReason({ ...base, search: "zz", selection: select([], areas) }), "No results for “zz”");
});

test("the view keeps a searched job whole, and says when it hides the match", () => {
  const rows = [rfs("26-1", "STSUTTO"), rfs("26-1", "STGUNDA"), frnsw("900", "428")];
  const found = filterJobs(indexJobs(rows), "stgunda");
  const inView = selectJobs(found, rowsByJob(rows), mine({ lgas: ["YASS VALLEY"] }), NO_FILTERS);
  assert.deepEqual(inView.shown[0].units.map((u) => u.name).sort(), ["STGUNDA", "STSUTTO"]);
  const hidden = selectJobs(found, rowsByJob(rows), mine({ stations: ["428"] }), NO_FILTERS);
  assert.equal(hiddenNote(hidden, true, NOW), "1 more outside your areas");
});

test("arrivals are one sentence however many there are", () => {
  const list = mergeEntries([rfs("26-1", "A1"), frnsw("900", "428")]);
  assert.equal(arrivalMessage([]), "");
  assert.equal(arrivalMessage(list.slice(0, 1)), "New job: Grass fire, 10 NORTH ST, SUTTON");
  assert.equal(arrivalMessage(list.slice(1)), "New job: AFA, 428 STATION");
  assert.equal(arrivalMessage(list), "2 new jobs. Latest: Grass fire, 10 NORTH ST, SUTTON");
});
