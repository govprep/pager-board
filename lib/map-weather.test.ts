import assert from "node:assert/strict";
import test from "node:test";
import { fdrForFbi, type StationFuelObservation } from "./fire-weather-observations";
import { AFDRS, fuelName, nextWeatherMode, ratingFor, ratingForFbi } from "./map-weather";

test("card ratings agree with the feed's own bands at every threshold", () => {
  for (const fbi of [0, 11, 12, 23, 24, 49, 50, 99, 100, 180]) {
    assert.equal(ratingForFbi(fbi), ratingFor(fdrForFbi(fbi)), String(fbi));
  }
  for (const missing of [null, undefined, -1]) assert.equal(ratingForFbi(missing), null);
  assert.equal(ratingFor(AFDRS.length), null);
});

test("fuel names drop repeats and survive missing metadata", () => {
  const fuel = (model: string | null, name: string | null, code: number | null) =>
    fuelName({ slot: "primary", model, name, code, fbi: null, fdr: null } satisfies StationFuelObservation);
  assert.equal(fuel("Grass", "grass", null), "Grass");
  assert.equal(fuel("Forest", "Dry", 3), "Forest — Dry · type 3");
  assert.equal(fuel(null, null, null), "Fuel metadata unavailable");
});

test("the weather button steps ratings, numbers, off, and round again", () => {
  assert.deepEqual([nextWeatherMode("fdr"), nextWeatherMode("fbi"), nextWeatherMode("off")], ["fbi", "off", "fdr"]);
});
