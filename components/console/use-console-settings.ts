"use client";

import { useEffect, useState } from "react";
import { areas } from "@/lib/console/areas";
import type { Playback, Screen } from "@/lib/console/display";
import { firstDistrict, readSettings, writeSettings } from "@/lib/console/settings";

const SAVED = "belterhub.console";
function saved(): string {
  try { return window.localStorage.getItem(SAVED) ?? ""; } catch { return ""; } // storage can be turned off
}

/** What is on screen. Kept in the address, for a TV's bookmark, and on this device. */
export function useConsoleSettings() {
  // Only ever rendered in the browser: AccessGate has to let it in first.
  const [initial] = useState(() => readSettings(window.location.search, saved(),
    // A wall display turns its own pages. In the hand that is only in the way.
    window.matchMedia("(prefers-reduced-motion: reduce), (max-width: 700px)").matches));
  const [areaId, setAreaId] = useState(initial.areaId);
  const [districtId, setDistrictId] = useState(initial.districtId);
  const [seconds, setSeconds] = useState(initial.seconds);
  const [pinned, setPinned] = useState(initial.pinned);
  const [playback, setPlayback] = useState<Playback>({ screen: initial.screen, page: 0, elapsed: 0, auto: initial.auto });
  const { screen, auto } = playback;

  useEffect(() => {
    const params = writeSettings({ areaId, districtId, screen, seconds, auto, pinned });
    window.history.replaceState(window.history.state, "", `${window.location.pathname}?${params}`);
    // Not the screen: it is only wherever the rotation had got to.
    params.delete("screen");
    try { window.localStorage.setItem(SAVED, params.toString()); } catch { /* the address still has it */ }
  }, [areaId, districtId, screen, seconds, auto, pinned]);

  const area = areas.find((item) => item.id === areaId)!;
  const show = (next: Screen) => setPlayback((state) => ({ ...state, screen: next, page: 0, elapsed: 0 }));
  return {
    area, seconds, pinned, playback, setPlayback, show,
    district: area.districts.find((item) => item.id === districtId)!,
    chooseArea(id: string) {
      setAreaId(id);
      setDistrictId(firstDistrict(areas.find((item) => item.id === id)!));
      setPinned(null);
      show("area");
    },
    chooseDistrict(id: string) { setDistrictId(id); show("district"); },
    chooseSeconds(next: number) { setSeconds(next); setPlayback((state) => ({ ...state, elapsed: 0 })); },
    /** Stay on one page of districts, or null to go back to showing them all. */
    choosePage(page: number | null) { setPinned(page); show("area"); },
  };
}
