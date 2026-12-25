import { createHash } from "node:crypto";
import sharp from "sharp";
import { memberRoute, png, PRIVATE, unavailable } from "@/lib/console/member";
import { stampInWindow } from "@/lib/console/radar";
import { recolorRadarPixels } from "@/lib/console/radar-colors";
import { mapCenter } from "@/lib/console/radar-geo";

// The same 2:1 view at both sizes; the smaller is for a plan without the larger.
const SIZES = [[1152, 576, 8], [576, 288, 7]] as const;

async function frame(time: string): Promise<Buffer> {
  const id = process.env.XWEATHER_CLIENT_ID, secret = process.env.XWEATHER_CLIENT_SECRET;
  if (!id || !secret) throw new Error("XWEATHER_CLIENT_ID/XWEATHER_CLIENT_SECRET not set");
  let status = 0;
  for (const [width, height, zoom] of SIZES) {
    const response = await fetch(
      `https://maps.api.xweather.com/${id}_${secret}/radar/${width}x${height}/${mapCenter.lat},${mapCenter.lon},${zoom}/${time}.png`,
      // Paid for by the image, and named by its time: one fetch serves every screen.
      { next: { revalidate: 600 }, signal: AbortSignal.timeout(15_000) },
    ).catch(() => { throw new Error("Xweather did not answer"); }); // its own error may quote the URL
    if (response.ok && response.headers.get("content-type")?.startsWith("image/png")) return Buffer.from(await response.arrayBuffer());
    status = response.status;
    if (status === 401 || status === 429) break;
  }
  throw new Error(`Xweather HTTP ${status}`);
}

export const GET = memberRoute(async (req) => {
  const time = new URL(req.url).searchParams.get("time") ?? "";
  if (!stampInWindow(time, 14, Date.now(), 40 * 60_000)) return new Response("Invalid radar time", { status: 400, headers: PRIVATE });
  try {
    const { data, info } = await sharp(await frame(time)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    recolorRadarPixels(data);
    const image = await sharp(data, { raw: { width: info.width, height: info.height, channels: 4 } }).png().toBuffer();
    return png(new Uint8Array(image), { "X-Radar-Frame-Hash": createHash("sha256").update(image).digest("hex") });
  } catch (error) {
    return unavailable("Xweather radar", error);
  }
});
