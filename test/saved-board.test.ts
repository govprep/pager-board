import test, { beforeEach } from "node:test";
import assert from "node:assert/strict";
import type { Incident } from "../lib/types";
import {
  MAX_AGE_MS, MAX_ROWS, MAX_SIZE, allowSavedBoard, forgetSavedBoard, lastUpdated, readSavedBoard, saveBoard,
} from "../components/board/saved-board";

const store = new Map<string, string>();
let blocked = false;
const guard = () => { if (blocked) throw new Error("SecurityError"); };
Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
  getItem: (k: string) => { guard(); return store.get(k) ?? null; },
  setItem: (k: string, v: string) => { guard(); store.set(k, v); },
  removeItem: (k: string) => { guard(); store.delete(k); },
} });
beforeEach(() => { store.clear(); blocked = false; });

const NOW = Date.parse("2026-12-25T02:00:00Z");
const rows = (n: number, raw = "line") => Array.from({ length: n }, (_, i): Incident => ({
  id: `26-${i}-A`, incidentNo: `26-${i}`, type: "AFA", unit: "A", location: "", coords: null,
  receivedAt: "2026-12-25T01:00:00Z", fields: {}, raw, stoppedAt: null, fireWeather: null,
}));

test("a signed-in device gets its last board back, with the time it was true", () => {
  allowSavedBoard();
  saveBoard(rows(3), NOW);
  assert.deepEqual(readSavedBoard(NOW + 60_000), { savedAt: NOW, incidents: rows(3) });
});

test("nothing is kept or shown without a session the server granted", () => {
  saveBoard(rows(1), NOW);
  assert.equal(store.size, 0);
  store.set("belterhub.board.last", JSON.stringify({ version: 1, savedAt: NOW, incidents: rows(1) }));
  assert.equal(readSavedBoard(NOW), null);
});

test("signing out clears it, and a tab still open can't put it back", () => {
  allowSavedBoard();
  saveBoard(rows(3), NOW);
  forgetSavedBoard();
  assert.equal(store.size, 0);
  saveBoard(rows(3), NOW);
  assert.equal(store.size, 0);
  assert.equal(readSavedBoard(NOW), null);
});

test("it is bounded in rows and in size, newest kept", () => {
  allowSavedBoard();
  saveBoard(rows(MAX_ROWS + 50), NOW);
  assert.equal(readSavedBoard(NOW)!.incidents.length, MAX_ROWS);
  saveBoard(rows(MAX_ROWS, "x".repeat(8000)), NOW);
  const kept = readSavedBoard(NOW)!.incidents;
  assert.ok(kept.length > 0 && kept.length < MAX_ROWS);
  assert.equal(kept[0].id, "26-0-A");
  assert.ok(store.get("belterhub.board.last")!.length <= MAX_SIZE);
});

test("an old board is dropped rather than shown, as is one from the future", () => {
  for (const now of [NOW + MAX_AGE_MS + 1, NOW - 3_600_000]) {
    allowSavedBoard();
    saveBoard(rows(1), NOW);
    assert.equal(readSavedBoard(now), null);
    assert.equal(store.has("belterhub.board.last"), false);
  }
});

test("damaged, foreign or blocked storage is no board, never an error", () => {
  allowSavedBoard();
  for (const text of ["{", "null", "[]", '{"version":0}', '{"version":1,"savedAt":1,"incidents":[{}]}', `{"version":1,"savedAt":"x","incidents":[]}`]) {
    store.set("belterhub.board.last", text);
    assert.equal(readSavedBoard(NOW), null, text);
  }
  blocked = true;
  allowSavedBoard();
  saveBoard(rows(1), NOW);
  assert.equal(readSavedBoard(NOW), null);
  forgetSavedBoard();
});

test("the time says which day, once that isn't today", () => {
  const at = new Date(2026, 11, 24, 14, 32).getTime();
  assert.equal(lastUpdated(at, new Date(2026, 11, 24, 18, 0).getTime()), "14:32");
  assert.match(lastUpdated(at, new Date(2026, 11, 25, 9, 0).getTime()), /^Thu,? 24 Dec, 14:32$/);
});
