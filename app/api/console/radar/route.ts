import { NextResponse } from "next/server";
import { cached } from "@/lib/console/cache";
import { memberRoute, PRIVATE, unavailable } from "@/lib/console/member";
import { parseRadarFrames } from "@/lib/console/radar";
import { STATION } from "@/lib/console/station";

// BoM's own radar loop: what the map plays when Xweather can't be had.
const load = cached(async () => {
  const response = await fetch(`https://reg.bom.gov.au/products/${STATION.radarId}.loop.shtml`, {
    headers: { "User-Agent": "incident-console/1.0" }, cache: "no-store", signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`BoM HTTP ${response.status}`);
  const frames = parseRadarFrames(await response.text(), STATION.radarId);
  if (!frames.length) throw new Error("BoM radar page listed no frames");
  return { frames };
}, () => 60_000);

export const GET = memberRoute(async () => {
  try {
    return NextResponse.json(await load(), { headers: PRIVATE });
  } catch (error) {
    return unavailable("Radar", error);
  }
});
