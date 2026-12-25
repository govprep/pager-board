import assert from "node:assert/strict";
import test from "node:test";
import type { Incident } from "./types";
import {
  arrivedJobs,
  dropOldRows,
  entriesInWindow,
  joinedForJob,
  joinedUnitKeys,
  lgaCounts,
  pendingLookups,
  placeEntries,
  toastFor,
  unitFlashKey,
  unitsByJob,
} from "./map-jobs";

const NOW = Date.parse("2026-12-25T02:00:00Z");

function row(incidentNo: string, unit: string, minutesAgo: number, extra: Partial<Incident> = {}): Incident {
  return {
    id: `${incidentNo}-${unit}`,
    incidentNo,
    type: "BUSH FIRE",
    unit,
    location: "",
    coords: null,
    receivedAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
    fields: {},
    raw: "",
    stoppedAt: null,
    fireWeather: null,
    ...extra,
  };
}

test("a job is in the window by when it started, not by its latest row", () => {
  const rows = [row("26-100001", "AAA1", 30), row("26-100001", "BBB1", 90), row("26-100002", "CCC1", 40)];
  assert.deepEqual(entriesInWindow(rows, 1, NOW).map((e) => e.key), ["26-100002"]);
  assert.deepEqual(entriesInWindow(rows, 4, NOW).map((e) => e.key), ["26-100002", "26-100001"]);
});

test("rows no window can show are dropped", () => {
  const rows = [row("26-1", "AAA1", 0), row("26-2", "BBB1", 30 * 60), row("26-3", "CCC1", 49 * 60)];
  assert.deepEqual(dropOldRows(rows, NOW).map((i) => i.incidentNo), ["26-1", "26-2"]);
});

test("jobs are placed exactly, by lookup, or not at all", () => {
  const entries = entriesInWindow([
    row("26-100001", "AAA1", 1, { coords: { lng: 150, lat: -33 }, location: "1 A ST" }),
    row("26-100002", "428 QUEANBEYAN", 2),
    row("26-100003", "BBB1", 3, { location: "A RD,NEATH,CESSNOCK CITY (NSW),2326" }),
    row("26-100004", "CCC1", 4, { location: "NOWHERE" }),
  ], 4, NOW);
  const held: Record<string, { lng: number; lat: number }> = { "QUEANBEYAN, NSW": { lng: 149.2, lat: -35.3 } };

  assert.deepEqual(
    placeEntries(entries, (q) => held[q]).map((p) => [p.entry.key, p.precision, p.place]),
    [["26-100001", "exact", "1 A ST"], ["26-100002", "station", "QUEANBEYAN"]],
  );
  // Only what isn't already known is asked for, and never the unplaceable.
  assert.deepEqual([...pendingLookups(entries, (q) => held[q]).keys()], ["NEATH, NSW 2326"]);
});

test("jobs sharing a suburb share one lookup", () => {
  const entries = entriesInWindow([row("26-100001", "428 QUEANBEYAN", 1), row("26-100002", "428 QUEANBEYAN", 2)], 4, NOW);
  assert.equal(pendingLookups(entries, () => null).size, 1);
});

test("a resource joining a held job is a join; a new job's resources are not", () => {
  const before = unitsByJob(entriesInWindow([row("26-100001", "AAA1", 5)], 4, NOW));
  const after = entriesInWindow(
    [row("26-100002", "CCC1", 0), row("26-100001", "BBB1", 1), row("26-100001", "AAA1", 5)], 4, NOW,
  );
  assert.deepEqual(joinedUnitKeys(after, before), [unitFlashKey("26-100001", "BBB1")]);
  assert.deepEqual(arrivedJobs(after, before, NOW).map((e) => e.key), ["26-100002"]);
});

test("an old job turning up late is not news", () => {
  const entries = entriesInWindow([row("26-100001", "AAA1", 10), row("26-100002", "BBB1", 11)], 4, NOW);
  assert.deepEqual(arrivedJobs(entries, new Map(), NOW).map((e) => e.key), ["26-100001"]);
});

test("the card gets only its own job's joined resources", () => {
  const joined = new Set([unitFlashKey("26-1", "428 QUEANBEYAN"), unitFlashKey("26-10", "AAA1")]);
  assert.deepEqual([...joinedForJob(joined, "26-1")], ["428 QUEANBEYAN"]);
  assert.equal(joinedForJob(joined, null), joinedForJob(new Set(), "26-1"), "one shared empty set");
});

test("a toast falls back to the incident number and first resource", () => {
  const [bare] = entriesInWindow([row("26-100001", "AAA1", 0, { type: "" })], 1, NOW);
  assert.deepEqual(toastFor(bare, 7), { key: "26-100001", label: "INCIDENT 26-100001", place: "AAA1", at: 7 });
  const [full] = entriesInWindow([row("26-100001", "AAA1", 0, { type: "Mva", location: "1 A ST,NEATH" })], 1, NOW);
  assert.equal(toastFor(full, 7).label, "MVA");
  assert.equal(toastFor(full, 7).place, "NEATH");
});

test("areas are counted per job, busiest first", () => {
  const at = (lga: string) => ({ location: `A RD,X,${lga} (NSW),2000` });
  const counts = lgaCounts([
    row("26-1", "AAA1", 0, at("CESSNOCK CITY")), row("26-1", "BBB1", 0, at("CESSNOCK CITY")),
    row("26-2", "AAA1", 0, at("BELLINGEN")), row("26-3", "AAA1", 0, at("BELLINGEN")),
  ]);
  assert.deepEqual(counts.map((c) => c.count), [2, 1]);
});
