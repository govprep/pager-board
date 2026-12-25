import { NextResponse } from "next/server";
import { cached } from "@/lib/console/cache";
import { memberRoute, PRIVATE, unavailable } from "@/lib/console/member";
import { inMapView } from "@/lib/console/radar-geo";
import { parseHistoricalWindObservation, parseWindObservations, selectMapWindObservations, windObservationMaxAgeMinutes } from "@/lib/console/wind";

const SOURCE = "https://www.bom.gov.au/fwo/IDN60920.xml";
// Young and Cootamundra report wind too rarely to be in the 10-minute product.
const OCCASIONAL = [
  { id: "073138", url: "https://www.bom.gov.au/fwo/IDN60801/IDN60801.94712.json" },
  { id: "073142", url: "https://www.bom.gov.au/fwo/IDN60801/IDN60801.94714.json" },
];

async function get(url: string) {
  const response = await fetch(url, { headers: { "User-Agent": "incident-console/1.0" }, cache: "no-store", signal: AbortSignal.timeout(12_000) });
  if (!response.ok) throw new Error(`BoM HTTP ${response.status}`);
  return response;
}

const load = cached(async () => {
  const [main, ...occasional] = await Promise.allSettled([
    get(SOURCE).then(async (res) => parseWindObservations(await res.text())),
    ...OCCASIONAL.map(async ({ id, url }) => {
      const site = parseHistoricalWindObservation(await (await get(url)).json(), id);
      return site ? [site] : [];
    }),
  ]);
  if (main.status === "rejected") throw main.reason;
  const now = Date.now();
  const sites = selectMapWindObservations([main, ...occasional]
    .flatMap((result) => result.status === "fulfilled" ? result.value : [])
    .filter((site) => {
      const age = now - Date.parse(site.observedAt);
      return inMapView(site.lat, site.lon) && age >= -5 * 60_000 && age <= windObservationMaxAgeMinutes(site) * 60_000;
    }));
  if (!sites.length) throw new Error("no recent observations in the map area");
  return { sites };
}, () => 5 * 60_000);

export const GET = memberRoute(async () => {
  try {
    return NextResponse.json(await load(), { headers: PRIVATE });
  } catch (error) {
    return unavailable("Wind observations", error);
  }
});
