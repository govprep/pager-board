// What can be held to without a browser: readable type, readable colour, and
// comments that point somewhere real. Layout itself is e2e/layout.spec.ts.
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const styles = readdirSync(join(root, "app/styles")).map((name) => `app/styles/${name}`);
const all = [...styles, "components/alerts.css", "components/admin/admin.css", "components/admin/health.css"];
const read = (path: string) => readFileSync(join(root, path), "utf8");
const css = (path: string) => read(path).replace(/\/\*[\s\S]*?\*\//g, "");

test("every stylesheet is imported, once", () => {
  const imported = [...read("app/globals.css").matchAll(/@import "\.\/(styles\/[\w-]+\.css)"/g)].map((m) => `app/${m[1]}`);
  assert.deepEqual([...imported].sort(), [...styles].sort());
});

test("nothing is set smaller than 12px", () => {
  for (const path of all) {
    for (const [rule, size, unit] of css(path).matchAll(/font(?:-size)?:[^;}]*?([\d.]+)(px|r?em|%|pt)/g)) {
      assert.ok(unit === "px" && Number(size) >= 12, `${path}: ${rule}`);
    }
  }
});

// ── contrast ────────────────────────────────────────────────────────────────
type RGB = [number, number, number];
const tokens = new Map([...css("app/styles/base.css").matchAll(/--([\w-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));

/** A token or literal colour, laid over `under` if it is see-through. */
function colour(value: string, under: RGB = [0, 0, 0]): RGB {
  const text = tokens.get(value) ?? value;
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(text);
  if (hex) return [1, 2, 3].map((i) => parseInt(hex[i], 16)) as RGB;
  const parts = /^rgba\(([^)]+)\)$/.exec(text)?.[1].split(",").map(Number);
  assert.ok(parts, `not a colour: ${value}`);
  return [0, 1, 2].map((i) => parts[i] * parts[3] + under[i] * (1 - parts[3])) as RGB;
}
function contrast(a: RGB, b: RGB): number {
  const light = (c: RGB) => {
    const [r, g, bl] = c.map((v) => v / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [light(a), light(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const WHITE: RGB = [255, 255, 255];
const flash = colour("row-new-bg", colour("bg"));
const surfaces: [string, RGB][] = [
  ["bg", colour("bg")], ["surface", colour("surface")], ["surface-2", colour("surface-2")],
  ["badge-bg", colour("badge-bg")], ["a flashing row", flash],
];
const text: [string, RGB, RGB][] = [
  ...["text", "text-2", "text-3"].flatMap((t) => surfaces.map(([name, on]): [string, RGB, RGB] => [`${t} on ${name}`, colour(t), on])),
  ...["fire", "rescue", "hazmat", "medical", "storm", "afa", "default"].map((t): [string, RGB, RGB] =>
    [`${t} tag`, colour(`tag-${t}-text`), colour(`tag-${t}-bg`)]),
  ...["badge", "badge-stopped", "badge-added"].map((b): [string, RGB, RGB] => [b, colour(`${b}-text`), colour(`${b}-bg`)]),
  ["stood down on a flashing row", colour("badge-stopped-text"), flash],
  ["error text", colour("tag-fire-text"), colour("bg")],
  ["warning text", colour("tag-rescue-text"), colour("surface")],
  ["reconnecting", colour("live-down"), colour("surface")],
  ["offline banner", [0, 0, 0], colour("live-down")],
  ["pressed button", colour("bg"), colour("text")],
  ["primary button", WHITE, colour("btn")],
  ["code screen error", colour("#ff8a8a"), colour("surface")],
  // Over the palest thing a satellite tile can put behind them.
  ["map controls", colour("text-2"), colour("rgba(12, 12, 14, 0.82)", WHITE)],
  ["map credits", colour("text-2"), colour("rgba(0, 0, 0, 0.8)", WHITE)],
  ["card map buttons", colour("text"), colour("rgba(20, 22, 28, 0.78)", WHITE)],
];

test("text meets WCAG AA (4.5:1)", () => {
  const failed = text.map(([name, a, b]) => [name, contrast(a, b)] as const).filter(([, ratio]) => ratio < 4.5);
  assert.deepEqual(failed.map(([name, ratio]) => `${name}: ${ratio.toFixed(2)}`), []);
});

test("the edges of controls, the focus ring and the live mark meet 3:1", () => {
  for (const name of ["control-border", "focus", "live", "live-down", "accent"]) {
    for (const [on, surface] of surfaces.slice(0, 3)) {
      const ratio = contrast(colour(name), surface);
      assert.ok(ratio >= 3, `${name} on ${on}: ${ratio.toFixed(2)}`);
    }
  }
});

test("comments in the styles name files that exist", () => {
  const places = ["components", "components/board", "components/map", "app/styles", "test", "lib", ""];
  for (const path of styles) {
    for (const [name] of read(path).matchAll(/[\w./-]+\.(?:tsx?|css)\b/g)) {
      const file = name.replace(/^\.\//, "");
      if (file === "mapbox-gl.css") continue;
      assert.ok(places.some((dir) => existsSync(join(root, dir, file))), `${path} mentions ${name}`);
    }
  }
});

test("the manifest's icons exist at the size it says", () => {
  const manifest = JSON.parse(read("public/manifest.webmanifest"));
  const size = (path: string) => {
    const png = readFileSync(join(root, path));
    assert.equal(png.toString("latin1", 1, 4), "PNG", path);
    return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
  };
  for (const icon of [...manifest.icons, ...manifest.shortcuts.flatMap((s: { icons: object[] }) => s.icons)]) {
    assert.equal(size(`public${icon.src}`), icon.sizes, icon.src);
  }
  assert.deepEqual(manifest.icons.map((i: { purpose: string }) => i.purpose), ["any", "any", "maskable"]);
  assert.equal(size("public/apple-touch-icon.png"), "180x180");
  assert.match(read("public/sw.js"), /badge: "\/badge-96\.png"/);
  assert.equal(size("public/badge-96.png"), "96x96");
});

// The class is taken off on a timer, not on animationend, so a timer shorter
// than its animation cuts the last blink off and a longer one overstays it.
test("the flash timers match the animations they clear", () => {
  const timers = ["components/board/use-flash.ts", "components/map/use-new-jobs.ts"]
    .map((path) => Number(/const FLASH_MS = ([\d_]+);/.exec(read(path))?.[1].replaceAll("_", "")));
  const runs = [...css("app/styles/board.css").matchAll(/animation: (row-new-pulse|unit-added-pulse) (\d+)ms step-end (\d+);/g)];
  assert.deepEqual(runs.map((m) => m[1]).sort(), ["row-new-pulse", "row-new-pulse", "unit-added-pulse", "unit-added-pulse"]);
  for (const [rule, , ms, times] of runs) {
    for (const timer of timers) assert.equal(Number(ms) * Number(times), timer, rule);
  }
});
