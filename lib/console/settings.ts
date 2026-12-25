import { areas, type Area } from "./areas";
import type { Screen } from "./display";

export const SCREENS: Record<Screen, string> = { area: "Area", district: "District", weather: "Weather", fire: "Fire weather" };
export const SECONDS = [10, 15, 20, 30];
export const PER_PAGE = 4;

export const areaPages = (area: Area) => Math.ceil(area.districts.length / PER_PAGE);
export const firstDistrict = (area: Area) => (area.districts.find((item) => item.id === "southern-highlands") ?? area.districts[0]).id;

export type ConsoleSettings = {
  areaId: string;
  districtId: string;
  screen: Screen;
  seconds: number;
  auto: boolean;
  /** The one page of districts chosen by hand, from 0; null to go through them all. */
  pinned: number | null;
};

/**
 * What to open on: the address, then what this device showed last. An address that
 * names an area is a whole setup, so nothing remembered from another is mixed in.
 */
export function readSettings(search: string, saved: string, still: boolean): ConsoleSettings {
  const address = new URLSearchParams(search);
  const params = address.has("area") ? address : new URLSearchParams([...new Map([...new URLSearchParams(saved), ...address])]);
  const area = areas.find((item) => item.id === params.get("area")) ?? areas[0];
  const screen = params.get("screen") ?? "";
  const seconds = Number(params.get("seconds"));
  const page = Number(params.get("page"));
  return {
    areaId: area.id,
    districtId: area.districts.find((item) => item.id === params.get("district"))?.id ?? firstDistrict(area),
    screen: Object.hasOwn(SCREENS, screen) ? screen as Screen : "area",
    seconds: SECONDS.includes(seconds) ? seconds : 15,
    auto: params.has("auto") ? params.get("auto") !== "0" : !still,
    pinned: Number.isInteger(page) && page >= 1 && page <= areaPages(area) ? page - 1 : null,
  };
}

export function writeSettings({ areaId, districtId, screen, seconds, auto, pinned }: ConsoleSettings): URLSearchParams {
  const params = new URLSearchParams({ area: areaId, district: districtId, screen, seconds: String(seconds), auto: auto ? "1" : "0" });
  if (pinned !== null) params.set("page", String(pinned + 1));
  return params;
}
