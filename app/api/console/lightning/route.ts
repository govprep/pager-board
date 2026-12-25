import { NextResponse } from "next/server";
import { cached } from "@/lib/console/cache";
import { mergeFlashes, parseFlashes, type Flash } from "@/lib/console/lightning";
import { memberRoute, PRIVATE, unavailable } from "@/lib/console/member";
import { STATION } from "@/lib/console/station";

// Each upstream request is paid for and looks back five minutes. Screens ask every
// minute, so the gap between requests is at most this plus a minute: under five.
const REFRESH_MS = 235_000;

let history: Flash[] = [];

const load = cached(async () => {
  const id = process.env.XWEATHER_CLIENT_ID, secret = process.env.XWEATHER_CLIENT_SECRET;
  if (!id || !secret) throw new Error("XWEATHER_CLIENT_ID/XWEATHER_CLIENT_SECRET not set");
  const url = new URL("https://data.api.xweather.com/lightning/flash/closest");
  url.search = new URLSearchParams({
    p: `${STATION.lat},${STATION.lon}`, radius: "40km", limit: "1000",
    from: "-5minutes", to: "now", client_id: id, client_secret: secret,
  }).toString();
  const response = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`Xweather HTTP ${response.status}`);
  const now = Date.now();
  history = mergeFlashes(history, parseFlashes(await response.json(), now), now);
  return { flashes: history, checkedAt: new Date(now).toISOString() };
}, () => REFRESH_MS);

export const GET = memberRoute(async () => {
  try {
    return NextResponse.json(await load(), { headers: PRIVATE });
  } catch (error) {
    return unavailable("Lightning", error);
  }
});
