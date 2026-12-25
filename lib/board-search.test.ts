import test from "node:test";
import assert from "node:assert/strict";
import type { Incident } from "./types";
import { jobKey, mergeById, mergeEntries } from "./entries";
import { filterJobs, indexJobs, unitMatches } from "../components/board/job-search";
import { LiveLog, admitLiveRow, applyEvents, foldLive, foldPage, patchKnown } from "../components/board/live-rows";
import { cardOf, type OpenJob } from "../components/board/open-job";

function row(no: string, unit: string, over: Partial<Incident> = {}): Incident {
  return {
    id: `${no}-${unit}`, incidentNo: no, type: "AFA", unit, location: "", coords: null,
    receivedAt: "2026-12-25T01:00:00+00:00", fields: {}, raw: "", stoppedAt: null, fireWeather: null, ...over,
  };
}
const names = (entry: { units: { name: string }[] } | null | undefined) => entry?.units.map((u) => u.name).sort();
const search = (rows: Incident[], term: string) => filterJobs(indexJobs(rows), term);

test("searching for a unit keeps every other unit on the job", () => {
  const rows = [row("26-1", "STSUTTO"), row("26-1", "STGUNDA"), row("26-1", "428 QUEANBEYAN"), row("26-2", "STCOOMA")];
  const jobs = search(rows, "stsutto");
  assert.equal(jobs.length, 1);
  assert.deepEqual(names(jobs[0]), ["428 QUEANBEYAN", "STGUNDA", "STSUTTO"]);
  assert.deepEqual(jobs[0].units.filter((u) => unitMatches(u.name, "stsutto")).map((u) => u.name), ["STSUTTO"]);
  assert.ok(unitMatches("428 QUEANBEYAN", " 428  Queanbeyan "));
  assert.ok(!unitMatches("STSUTTO", " "));
});

test("a search matches what the merged job displays", () => {
  const rows = [
    row("26-1", "STSUTTO", { type: "AFA", location: "1 TEST ST,SUTTON,YASS VALLEY (NSW),2620" }),
    row("26-1", "STGUNDA", { type: "STRUCTURE FIRE", receivedAt: "2026-12-25T01:05:00+00:00" }),
  ];
  // The board prints a space after each comma, and the re-type beside units
  // that were only ever paged the original type.
  for (const term of ["sutton, yass", "SUTTON,YASS", "1 test st sutton", "structure fire stsutto"]) {
    assert.equal(search(rows, term).length, 1, term);
  }
  // Text from two different rows is not a phrase anyone can see.
  assert.equal(search([row("26-1", "A1", { raw: "one" }), row("26-1", "B1", { raw: "two" })], "one 26-1").length, 0);
});

test("a blank search shows everything and jobs without a number stay apart", () => {
  const rows = [row("", "NEEDLE"), row("", "HAY"), row(" ", "HAY2")];
  assert.equal(search(rows, " , ").length, 3);
  assert.deepEqual(search(rows, "needle").map(names), [["NEEDLE"]]);
  assert.equal(new Set(rows.map(jobKey)).size, 3);
  assert.equal(mergeEntries(rows).length, 3);
});

test("live rows fold into held jobs only", () => {
  const found = [row("26-1", "A")];
  const holds = (inc: Incident) => found.some((f) => jobKey(f) === jobKey(inc));
  const added = applyEvents(found, [{ kind: "upsert", row: row("26-1", "B") }], holds);
  assert.deepEqual(added.map((i) => i.unit).sort(), ["A", "B"]);
  // Unrelated traffic must not even change the array's identity.
  assert.equal(applyEvents(found, [{ kind: "upsert", row: row("26-9", "Z") }], holds), found);
  assert.equal(applyEvents(found, [{ kind: "delete", id: "nope" }], holds), found);
  const stopped = applyEvents(found, [{ kind: "upsert", row: row("26-1", "A", { stoppedAt: "x" }) }], holds);
  assert.equal(stopped[0].stoppedAt, "x");
  assert.deepEqual(applyEvents(found, [{ kind: "delete", id: "26-1-A" }], holds), []);
});

test("a response is brought up to date with what arrived while it was in flight", () => {
  const log = new LiveLog();
  log.record({ kind: "upsert", row: row("26-1", "BEFORE") });
  const since = log.revision;
  log.record({ kind: "upsert", row: row("26-1", "A", { stoppedAt: "x" }) });
  const updated = applyEvents([row("26-1", "A")], log.since(since), () => false);
  assert.deepEqual(updated.map((i) => [i.unit, i.stoppedAt]), [["A", "x"]]);
});

test("a live row older than the loaded page waits for the scroll to reach it", () => {
  const held = [row("26-2", "A")];
  const old = row("26-1", "B", { receivedAt: "2026-12-24T00:00:00+00:00" });
  assert.equal(admitLiveRow(held, old, true), held);
  assert.equal(admitLiveRow(held, old, false).length, 2);
  assert.equal(admitLiveRow(held, row("26-3", "C", { receivedAt: "2026-12-25T02:00:00+00:00" }), true).length, 2);
  assert.equal(admitLiveRow([...held, old], { ...old, stoppedAt: "x" }, true).find((i) => i.id === old.id)?.stoppedAt, "x");
});

test("search results freshen loaded rows without adding history to the board", () => {
  const patched = patchKnown([row("26-1", "A")], [row("26-1", "A", { stoppedAt: "x" }), row("26-1", "B")]);
  assert.deepEqual(patched.map((i) => [i.unit, i.stoppedAt]), [["A", "x"]]);
});

test("an open card follows its job and says when it has gone", () => {
  const open = (over: Partial<OpenJob>): OpenJob => ({ no: "26-1", rows: [], phase: "loading", ...over });
  const one = cardOf(open({ rows: [row("26-1", "A")] }), []);
  assert.deepEqual([names(one.entry), one.notice], [["A"], null]);
  // A unit added while the card is open, via the board's own rows.
  assert.deepEqual(names(cardOf(open({ rows: [row("26-1", "A")], phase: "ready" }), [row("26-1", "B"), row("26-2", "Z")]).entry), ["A", "B"]);
  // Not on the loaded page: say so while looking, and tell gone from failed.
  assert.deepEqual(cardOf(open({}), [row("26-2", "Z")]), { entry: null, notice: "loading" });
  assert.deepEqual(cardOf(open({ phase: "error" }), []), { entry: null, notice: "error" });
  assert.deepEqual(cardOf(open({ phase: "ready" }), []), { entry: null, notice: "missing" });
  // The server's word that it's gone beats a stale row still on the board.
  assert.deepEqual(cardOf(open({ phase: "missing" }), [row("26-1", "A")]), { entry: null, notice: "missing" });
  // A failed re-read keeps the card that is already open.
  assert.deepEqual(names(cardOf(open({ phase: "error", rows: [row("26-1", "A")] }), []).entry), ["A"]);
  assert.equal(mergeById([row("26-1", "A")], [row("26-1", "A")]).length, 1);
});

// ── fetched pages meeting held rows ─────────────────────────────────────────

/** Row n, a minute newer than row n - 1. */
const nth = (n: number, over: Partial<Incident> = {}) =>
  row(`26-${String(n).padStart(4, "0")}`, "A", { receivedAt: new Date(Date.UTC(2026, 11, 1, 0, n)).toISOString(), ...over });
/** Rows `to` down to `from`, newest first, as a page arrives. */
const span = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => nth(to - i));
const numbers = (rows: Incident[]) => rows.map((i) => Number(i.incidentNo.slice(3)));

test("a live row landing before the first page neither hides older pages nor costs the page", () => {
  const log = new LiveLog();
  const since = log.revision;
  log.record({ kind: "upsert", row: nth(11) });
  const { rows, reset } = foldPage([nth(11)], span(1, 10), { whole: false, top: null });
  assert.equal(reset, true, "the first page starts the paging, whatever is already held");
  assert.deepEqual(numbers(foldLive(rows, log.since(since), true)), numbers(span(1, 11)));
});

test("a page that joins up keeps older rows and drops ones deleted meanwhile", () => {
  const { rows, reset } = foldPage(span(1, 20), span(11, 22).filter((i) => i.incidentNo !== "26-0015"), { whole: false, top: nth(20) });
  assert.equal(reset, false);
  assert.deepEqual(numbers(rows), numbers(span(1, 22)).filter((n) => n !== 15));
});

test("a page that doesn't reach what is held replaces it", () => {
  const { rows, reset } = foldPage(span(1, 20), span(31, 40), { whole: false, top: nth(20) });
  assert.equal(reset, true);
  assert.deepEqual(numbers(rows), numbers(span(31, 40)));
});

test("live rows that arrive on waking don't disguise the gap", () => {
  // Rejoined before the read came back: 40 is held, but 21 to 30 never will be.
  const { rows, reset } = foldPage([nth(40), ...span(1, 20)], span(31, 40), { whole: false, top: nth(20) });
  assert.equal(reset, true);
  assert.deepEqual(numbers(rows), numbers(span(31, 40)));
});

test("a page reaching past everything held is not a gap", () => {
  // Rows were deleted, so the newest page now goes further back than before.
  assert.equal(foldPage(span(11, 20), span(8, 17), { whole: false, top: nth(20) }).reset, false);
});

test("a short page is the whole table", () => {
  const { rows } = foldPage(span(1, 20), span(18, 19), { whole: true, top: nth(20) });
  assert.deepEqual(numbers(rows), [19, 18]);
  assert.deepEqual(foldPage(span(1, 3), [], { whole: true, top: nth(3) }).rows, []);
});

test("live changes made while a page was in flight survive it", () => {
  const events = [
    { kind: "upsert" as const, row: nth(12, { stoppedAt: "x" }) },
    { kind: "delete" as const, id: nth(13).id },
    { kind: "upsert" as const, row: nth(0) },
  ];
  const rows = foldLive(span(10, 15), events, true);
  assert.deepEqual(numbers(rows), [15, 14, 12, 11, 10], "and history still waits for the scroll");
  assert.equal(rows.find((i) => i.incidentNo === "26-0012")?.stoppedAt, "x");
});
