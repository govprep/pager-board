import { memberRoute, png, PRIVATE, unavailable } from "@/lib/console/member";
import { stampInWindow } from "@/lib/console/radar";
import { STATION } from "@/lib/console/station";

export const GET = memberRoute(async (req) => {
  const stamp = new URL(req.url).searchParams.get("stamp") ?? "";
  if (!stampInWindow(stamp, 12, Date.now(), 3 * 60 * 60_000, 5 * 60_000)) return new Response("Invalid radar frame", { status: 400, headers: PRIVATE });
  try {
    // A frame never changes once it exists, so Next's shared cache is safe here.
    const response = await fetch(`https://reg.bom.gov.au/radar/${STATION.radarId}.T.${stamp}.png`, {
      headers: { "User-Agent": "incident-console/1.0" }, next: { revalidate: 3600 }, signal: AbortSignal.timeout(12_000),
    });
    if (!response.ok || !response.headers.get("content-type")?.startsWith("image/png")) throw new Error(`BoM HTTP ${response.status}`);
    return png(await response.arrayBuffer());
  } catch (error) {
    return unavailable("Radar frame", error);
  }
});
