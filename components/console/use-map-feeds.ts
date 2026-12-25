"use client";

import { useEffect, useRef, useState } from "react";
import { isOld } from "@/lib/console/display";
import { mergeFlashes, type Flash } from "@/lib/console/lightning";
import { distinctRadarFrames, type RadarFrame } from "@/lib/console/radar";
import type { MapWindObservation } from "@/lib/console/wind";
import { authenticatedFetch } from "@/lib/session-client";

export type LayerStatus = "loading" | "live" | "stale" | "unavailable";
export type RadarSource = "xweather" | "bom";
type Shown = RadarFrame & { url: string };

const MINUTE = 60_000;
const SLOT_MS = 10 * MINUTE;
const RETRY_MS = 30_000;

/** Run now, then again after however long each run asks for. A failed run is retried soon. */
function usePolling(run: (signal: AbortSignal) => Promise<number>, onFail: () => void) {
  // The caller's functions are remade every render; the loop belongs to the first.
  const latest = useRef({ run, onFail });
  latest.current = { run, onFail };
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function loop() {
      let wait = RETRY_MS;
      try {
        if (document.visibilityState !== "hidden") wait = await latest.current.run(controller.signal);
      } catch {
        if (!controller.signal.aborted) latest.current.onFail();
      }
      if (!controller.signal.aborted) timer = setTimeout(() => void loop(), wait);
    }
    void loop();
    return () => { controller.abort(); clearTimeout(timer); };
  }, []);
}

async function read(path: string, signal: AbortSignal): Promise<Response> {
  const res = await authenticatedFetch(path, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
  if (!res.ok) throw new Error(String(res.status));
  return res;
}

async function readPng(path: string, signal: AbortSignal) {
  const res = await read(path, signal);
  const blob = await res.blob();
  if (!blob.type.startsWith("image/png")) throw new Error("Not a radar image");
  return { blob, hash: res.headers.get("X-Radar-Frame-Hash") ?? "" };
}

const failed = <T extends { status: LayerStatus }>(state: T, hasData: boolean): T => ({ ...state, status: hasData ? "stale" : "unavailable" });

/** The last half hour of rain: Xweather's, or BoM's own radar when that can't be had. */
export function useRadar() {
  const [radar, setRadar] = useState<{ frames: Shown[]; source: RadarSource | null; status: LayerStatus }>({ frames: [], source: null, status: "loading" });
  const held = useRef<(RadarFrame & { blob: Blob; hash: string })[]>([]);
  const lastSlot = useRef(0);

  function present(frames: (RadarFrame & { blob: Blob })[], source: RadarSource) {
    setRadar({
      frames: frames.map(({ stamp, observedAt, blob }) => ({ stamp, observedAt, url: URL.createObjectURL(blob) })),
      source,
      status: isOld(frames.at(-1)!.observedAt, Date.now(), 20) ? "stale" : "live",
    });
  }

  async function xweather(signal: AbortSignal) {
    const slot = Math.floor(Date.now() / SLOT_MS) * SLOT_MS;
    if (slot === lastSlot.current) return;
    const results = await Promise.allSettled((held.current.length ? [0] : [30, 20, 10, 0]).map(async (back) => {
      const observedAt = new Date(slot - back * MINUTE).toISOString();
      const time = observedAt.replace(/\D/g, "").slice(0, 14);
      return { stamp: time.slice(0, 12), observedAt, ...await readPng(`/api/console/radar/xweather?time=${time}`, signal) };
    }));
    const received = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    signal.throwIfAborted();
    if (!received.length) throw new Error("No Xweather radar");
    held.current = distinctRadarFrames([...held.current, ...received].filter((item) => Date.parse(item.observedAt) >= slot - 30 * MINUTE));
    lastSlot.current = slot;
    present(held.current, "xweather");
  }

  async function bom(signal: AbortSignal) {
    const { frames } = await (await read("/api/console/radar", signal)).json() as { frames: RadarFrame[] };
    const results = await Promise.allSettled(frames.map(async (frame) =>
      ({ ...frame, ...await readPng(`/api/console/radar/frame?stamp=${frame.stamp}`, signal) })));
    const received = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
    signal.throwIfAborted();
    if (!received.length) throw new Error("No BoM radar");
    held.current = [];
    lastSlot.current = 0;
    present(received, "bom");
  }

  usePolling(async (signal) => {
    try {
      await xweather(signal);
    } catch {
      signal.throwIfAborted();
      await bom(signal);
    }
    return 2 * MINUTE;
  }, () => setRadar((state) => failed(state, state.frames.length > 0)));

  useEffect(() => () => radar.frames.forEach((frame) => URL.revokeObjectURL(frame.url)), [radar.frames]);
  return radar;
}

export function useWind() {
  const [wind, setWind] = useState<{ sites: MapWindObservation[]; status: LayerStatus }>({ sites: [], status: "loading" });
  usePolling(async (signal) => {
    const { sites } = await (await read("/api/console/wind", signal)).json() as { sites: MapWindObservation[] };
    setWind({ sites, status: "live" });
    return 5 * MINUTE;
  }, () => setWind((state) => failed(state, state.sites.length > 0)));
  return wind;
}

export function useLightning() {
  const [lightning, setLightning] = useState<{ flashes: Flash[]; checkedAt: string | null; status: LayerStatus }>({ flashes: [], checkedAt: null, status: "loading" });
  usePolling(async (signal) => {
    const { flashes, checkedAt } = await (await read("/api/console/lightning", signal)).json() as { flashes: Flash[]; checkedAt: string };
    setLightning((state) => ({ flashes: mergeFlashes(state.flashes, flashes, Date.now()), checkedAt, status: "live" }));
    // Every minute, though the server asks Xweather far less often: see its route.
    return MINUTE;
  }, () => setLightning((state) => failed(state, state.checkedAt !== null)));
  return lightning;
}
