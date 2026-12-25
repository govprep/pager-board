import test from "node:test";
import assert from "node:assert/strict";
import { dropPlan, justArrived, type RowBox } from "../components/board/drop-plan";

// A 30px date heading, then rows of 50px.
const rows = (...keys: string[]): RowBox[] => keys.map((key, i) => ({ key, top: 30 + i * 50, height: 50 }));
const top = { scrollTop: 0, height: 600 };
const plan = (keys: string[], fresh: string[], view = top) => Object.fromEntries(dropPlan(rows(...keys), new Set(fresh), view));

test("a new job starts out of sight above the list, and the rest where they were", () => {
  assert.deepEqual(plan(["new", "a", "b"], ["new"]), { new: 80, a: 50, b: 50 });
});

test("a late page falls past newer jobs, which stay still", () => {
  assert.deepEqual(plan(["a", "late", "b"], ["late"]), { late: 130, b: 50 });
});

test("several at once fall together, and the rows between make room for each", () => {
  assert.deepEqual(plan(["n1", "a", "n2", "b"], ["n1", "n2"]), { n1: 180, a: 50, n2: 180, b: 100 });
});

test("nothing moves without a new job on show", () => {
  assert.deepEqual(plan(["a", "b"], []), {});
  assert.deepEqual(plan(["a", "b"], ["filtered-out"]), {});
});

test("nothing moves under someone who has scrolled down", () => {
  assert.deepEqual(plan(["new", "a"], ["new"], { scrollTop: 200, height: 600 }), {});
});

test("rows below the screen are left alone", () => {
  assert.deepEqual(plan(["new", "a", "b", "c"], ["new"], { scrollTop: 0, height: 90 }), { new: 80, a: 50, b: 50 });
  assert.deepEqual(plan(["a", "b", "late"], ["late"], { scrollTop: 0, height: 100 }), {});
});

test("a job is only just arrived once", () => {
  assert.deepEqual([...justArrived(new Set(["a", "b"]), new Set(["a"]))], ["b"]);
  assert.deepEqual([...justArrived(new Set(["a"]), new Set(["a"]))], []);
});
