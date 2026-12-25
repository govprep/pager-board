import assert from "node:assert/strict";
import test from "node:test";
import type { CurrentFireWeatherStation } from "./fire-weather-observations";
import { featureFor, scatter, TYPE_COLOR, weatherFeature, type Placed } from "./map-features";

const NOW = Date.parse("2026-12-25T02:00:00Z");
const AT = { lng: 149.2, lat: -35.3 };

function placed(precision: Placed["precision"], minutesAgo = 0, type = "AFA"): Placed {
  return {
    coords: AT,
    precision,
    place: "QUEANBEYAN",
    entry: {
      key: "26-100001",
      units: [],
      inc: {
        id: "26-100001-A", incidentNo: "26-100001", type, unit: "A", location: "", coords: null,
        receivedAt: new Date(NOW - minutesAgo * 60_000).toISOString(),
        fields: {}, raw: "", stoppedAt: null, fireWeather: null,
      },
    },
  };
}

test("scatter is stable per job and stays within a few hundred metres", () => {
  const keys = Array.from({ length: 200 }, (_, i) => `26-${100000 + i}`);
  const seen = new Set<string>();
  for (const key of keys) {
    const p = scatter(key, AT);
    assert.deepEqual(p, scatter(key, AT));
    const metres = Math.hypot(
      (p.lat - AT.lat) * 111_320,
      (p.lng - AT.lng) * 111_320 * Math.cos((AT.lat * Math.PI) / 180),
    );
    assert.ok(metres > 59 && metres < 261, `${key}: ${metres}`);
    seen.add(`${p.lng},${p.lat}`);
  }
  assert.ok(seen.size > 150, "jobs in one suburb must not stack");
});

test("only an approximate pin is moved off its point", () => {
  assert.deepEqual(featureFor(placed("exact"), NOW, 1, false).geometry.coordinates, [AT.lng, AT.lat]);
  assert.notDeepEqual(featureFor(placed("station"), NOW, 1, false).geometry.coordinates, [AT.lng, AT.lat]);
});

test("heat weight fades across the window and never reaches zero", () => {
  const weight = (minutes: number) => featureFor(placed("exact", minutes), NOW, 60 * 60_000, false).properties.weight;
  assert.equal(weight(0), 1);
  assert.equal(weight(30), 0.5);
  assert.equal(weight(60), 0.2);
  assert.equal(weight(-5), 1, "a clock ahead of ours is not over-weighted");
});

test("a job with no type still has a colour and a label", () => {
  const { properties } = featureFor(placed("exact", 0, ""), NOW, 1, true);
  assert.equal(properties.color, TYPE_COLOR.default);
  assert.equal(properties.label, "26-100001");
  assert.equal(properties.fresh, true);
});

test("a station with no reading is marked, not drawn as low danger", () => {
  const station = { id: "s", lat: -33, lng: 150, maxFbi: null, maxFdr: null, olderThan30Min: false, incomplete: false };
  const feature = (stale: boolean) => weatherFeature(station as CurrentFireWeatherStation, stale).properties;
  assert.equal(feature(false).maxFbi, -1);
  assert.equal(feature(false).old, false);
  assert.equal(feature(true).old, true, "a stale snapshot ages every station in it");
});
