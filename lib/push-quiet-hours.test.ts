import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_PREFS, minutesToTime, quietWindow, sanitizePrefs, timeToMinutes } from "./alert-prefs";

const quiet = (quietStart: unknown, quietEnd: unknown) => {
  const p = sanitizePrefs({ quietStart, quietEnd });
  return [p.quietStart, p.quietEnd];
};

test("quiet hours are off unless asked for", () => {
  assert.equal(DEFAULT_PREFS.quietStart, null);
  assert.deepEqual(quiet(undefined, undefined), [null, null]);
});

test("a valid window is kept, including across midnight and at 00:00", () => {
  assert.deepEqual(quiet(1320, 360), [1320, 360]);
  assert.deepEqual(quiet(0, 1439), [0, 1439]);
});

test("anything malformed means off, never a surprise silence", () => {
  for (const [a, b] of [[1320, null], [null, 360], [-1, 360], [1440, 360], [22.5, 360], ["1320", "360"], [true, 5], [600, 600], [NaN, 5]]) {
    assert.deepEqual(quiet(a, b), [null, null], `${a}-${b}`);
    assert.equal(quietWindow(a, b), null);
  }
});

test("times convert both ways", () => {
  for (const m of [0, 390, 1320, 1439]) assert.equal(timeToMinutes(minutesToTime(m)), m);
  assert.equal(minutesToTime(390), "06:30");
  for (const bad of ["", "24:00", "6:30", "12:60"]) assert.equal(timeToMinutes(bad), null);
});
