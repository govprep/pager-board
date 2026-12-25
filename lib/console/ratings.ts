import { councilKey, districtForCouncil, fireDangerRegionsForDistrict, fireWeatherAreasForDistrict, type District } from "./areas";
import { forecastDayAt } from "./display";
import { retainedDay } from "./outlook";
import type { DashboardData, FireWeatherDay, FireWeatherRating, Incident } from "./types";

const ORDER: Record<FireWeatherRating, number> = { "No rating": 0, Moderate: 1, High: 2, Extreme: 3, Catastrophic: 4 };
const worst = (ratings: FireWeatherRating[]) => [...ratings].sort((a, b) => ORDER[b] - ORDER[a])[0];

export type DistrictRating = {
  rating: FireWeatherRating;
  /** Total fire ban; undefined when nobody has said, which is not a no. */
  ban: boolean | undefined;
  stale: boolean;
  source: string;
};

/** BoM's outlook for a day: from the latest issue, or kept from the one before. */
export function outlookDay(data: DashboardData, now: number, offset = 0): { day: FireWeatherDay; retained: boolean } | null {
  const outlook = data.fireDanger.data;
  if (!outlook) return null;
  const latest = forecastDayAt(outlook.days, now, offset);
  if (latest) return { day: latest, retained: false };
  const kept = retainedDay(outlook.entries, now, offset);
  return kept ? { day: kept, retained: true } : null;
}

/**
 * What the RFS declared for a district, the worst of them where it crosses
 * regions. Failing that BoM's outlook, which can't say whether there is a ban.
 */
export function districtRating(district: District, data: DashboardData, now: number, offset: 0 | 1 = 0): DistrictRating | null {
  const regions = fireDangerRegionsForDistrict(district, data.rfsFireDanger.data);
  if (regions.length) return {
    rating: worst(regions.map((region) => offset === 0 ? region.today : region.tomorrow)),
    ban: regions.some((region) => offset === 0 ? region.banToday : region.banTomorrow),
    stale: data.rfsFireDanger.status !== "live",
    source: "NSW RFS",
  };
  const outlook = outlookDay(data, now, offset);
  const cells = outlook ? fireWeatherAreasForDistrict(district).map((area) => outlook.day[area]).filter((cell) => cell != null) : [];
  return cells.length ? {
    rating: worst(cells.map((cell) => cell.rating)),
    ban: undefined,
    stale: outlook!.retained || data.fireDanger.status !== "live",
    source: "BoM outlook · ban status unavailable",
  } : null;
}

// The RFS runs Murrumbidgee from two offices, north and south, and the incident feed
// doesn't say which half. Shown in both: twice is better than not at all.
const SPLIT_COUNCILS: Record<string, string[]> = { murrumbidgee: ["mia", "mid-murray"] };

export const incidentsIn = (district: District, incidents: Incident[]) => incidents.filter(({ councilArea }) =>
  councilArea != null && (districtForCouncil(councilArea)?.id === district.id || SPLIT_COUNCILS[councilKey(councilArea)]?.includes(district.id)));
