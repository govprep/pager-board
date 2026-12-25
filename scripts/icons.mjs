// Draws the app's icons from public/logo.jpg: `node scripts/icons.mjs`.
//
// The logo is a 640x202 strip, far too wide to be an icon, so its two halves are
// stacked instead: the white word over the orange tile. sharp comes with Next;
// it is not a dependency of ours, and nothing at runtime needs this script.
import sharp from "sharp";
import { fileURLToPath } from "node:url";

sharp.concurrency(1);
sharp.cache(false);

const at = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));
const ORANGE = { r: 247, g: 151, b: 29 };
const WHITE = { r: 255, g: 255, b: 255 };
// Where each half sits in the logo.
const WORD = { left: 30, top: 52, width: 336, height: 96 };
const TILE = { left: 372, top: 27, width: 242, height: 150 };

/**
 * One half of the logo as a solid colour with a clean edge. Both halves are light
 * on black, so brightness is coverage: enlarge it, then steepen it, and the JPEG
 * noise and the softness of the enlargement both go.
 */
async function piece(area, width, colour) {
  const height = Math.round((width * area.height) / area.width);
  const large = await sharp(at("public/logo.jpg")).extract(area).extractChannel("red")
    .resize(width * 4, height * 4, { kernel: "cubic", fit: "fill" }).blur(4).raw().toBuffer();
  const mask = await sharp(large, { raw: { width: width * 4, height: height * 4, channels: 1 } })
    .linear(5, -5 * 110).resize(width, height).extractChannel(0).raw().toBuffer();
  const input = await sharp({ create: { width, height, channels: 3, background: colour } })
    .joinChannel(mask, { raw: { width, height, channels: 1 } }).png().toBuffer();
  return { input, width, height };
}

/** `share` is how much of the square's width the artwork takes. */
async function icon(file, size, share) {
  const width = Math.round(size * share);
  const word = await piece(WORD, width, WHITE);
  const tile = await piece(TILE, width, ORANGE);
  const gap = Math.round(size * 0.035);
  const left = Math.round((size - width) / 2);
  const top = Math.round((size - word.height - gap - tile.height) / 2);
  await sharp({ create: { width: size, height: size, channels: 3, background: "#000" } })
    .composite([
      { input: word.input, left, top },
      { input: tile.input, left, top: top + word.height + gap },
    ])
    .png({ compressionLevel: 9, palette: true }).toFile(at(file));
}

await icon("public/icon-192.png", 192, 0.8);
await icon("public/icon-512.png", 512, 0.8);
// Android may crop to a circle of 80% of the width; this keeps every corner in it.
await icon("public/icon-maskable-512.png", 512, 0.56);
await icon("public/apple-touch-icon.png", 180, 0.76);
await icon("app/icon.png", 96, 0.88);

// Android draws a notification's badge from its alpha alone, in one colour.
const badge = await piece(TILE, 92, WHITE);
await sharp({ create: { width: 96, height: 96, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .composite([{ input: badge.input, gravity: "centre" }])
  .png({ compressionLevel: 9 }).toFile(at("public/badge-96.png"));
