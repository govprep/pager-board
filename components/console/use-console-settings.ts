"use client";

import { useEffect, useState } from "react";
import { areas, type Area } from "@/lib/console/areas";
import type { Playback, Screen } from "@/lib/console/display";

export const SCREENS: Record<Screen, string> = { area: "Area", district: "District", weather: "Weather", fire: "Fire weather" };
export const SECONDS = [10, 15, 20, 30];

const firstDistrict = (area: Area) => (area.districts.find((item) => item.id === "southern-highlands") ?? area.districts[0]).id;

/** What is on screen. Kept in the address, so a TV can be set up once and bookmarked. */
export function useConsoleSettings() {
  // Only ever rendered in the browser: AccessGate has to let it in first.
  const [initial] = useState(() => {
    const params = new URLSearchParams(window.location.search);
    const area = areas.find((item) => item.id === params.get("area")) ?? areas[0];
    const screen = params.get("screen") ?? "";
    const seconds = Number(params.get("seconds"));
    // A wall display turns its own pages. In the hand that is only in the way.
    const still = window.matchMedia("(prefers-reduced-motion: reduce), (max-width: 700px)").matches;
    return {
      areaId: area.id,
      districtId: area.districts.find((item) => item.id === params.get("district"))?.id ?? firstDistrict(area),
      seconds: SECONDS.includes(seconds) ? seconds : 15,
      playback: {
        screen: Object.hasOwn(SCREENS, screen) ? screen as Screen : "area",
        page: 0, elapsed: 0,
        auto: params.has("auto") ? params.get("auto") !== "0" : !still,
      } satisfies Playback,
    };
  });
  const [areaId, setAreaId] = useState(initial.areaId);
  const [districtId, setDistrictId] = useState(initial.districtId);
  const [seconds, setSeconds] = useState(initial.seconds);
  const [playback, setPlayback] = useState<Playback>(initial.playback);
  const { screen, auto } = playback;

  useEffect(() => {
    const params = new URLSearchParams({ area: areaId, district: districtId, screen, seconds: String(seconds), auto: auto ? "1" : "0" });
    window.history.replaceState(window.history.state, "", `${window.location.pathname}?${params}`);
  }, [areaId, districtId, screen, seconds, auto]);

  const area = areas.find((item) => item.id === areaId)!;
  const show = (next: Screen) => setPlayback((state) => ({ ...state, screen: next, page: 0, elapsed: 0 }));
  return {
    area, seconds, playback, setPlayback, show,
    district: area.districts.find((item) => item.id === districtId)!,
    chooseArea(id: string) {
      setAreaId(id);
      setDistrictId(firstDistrict(areas.find((item) => item.id === id)!));
      show("area");
    },
    chooseDistrict(id: string) { setDistrictId(id); show("district"); },
    chooseSeconds(next: number) { setSeconds(next); setPlayback((state) => ({ ...state, elapsed: 0 })); },
  };
}
