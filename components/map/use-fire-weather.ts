"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { CurrentFireWeatherStation } from "@/lib/fire-weather-observations";
import type { FireWeatherCoverage } from "@/lib/fire-weather-coverage";
import { demoFireWeather } from "@/lib/map-demo";

// BOM's station product is a 10-minute observation. Polling faster creates more
// requests without creating newer weather.
const WEATHER_REFRESH_MS = 10 * 60_000;

// The station observations, their coverage surface, and which one is open.
export function useFireWeather(tokenRef: RefObject<() => string | null>, demo: boolean) {
  const [weatherStations, setWeatherStations] = useState<CurrentFireWeatherStation[]>([]);
  const [weatherCoverage, setWeatherCoverage] = useState<FireWeatherCoverage>({
    type: "FeatureCollection",
    features: [],
  });
  const [weatherStale, setWeatherStale] = useState(false);
  const [weatherError, setWeatherError] = useState("");
  const [selectedWeatherId, setSelectedWeatherId] = useState<string | null>(null);
  const weatherStationsRef = useRef<CurrentFireWeatherStation[]>([]);
  const selectedWeatherRef = useRef<string | null>(null);

  useEffect(() => { weatherStationsRef.current = weatherStations; }, [weatherStations]);
  useEffect(() => { selectedWeatherRef.current = selectedWeatherId; }, [selectedWeatherId]);
  // The ref is written here as well as mirrored, so a style reload or a click in
  // the same tick sees the new choice.
  const selectWeather = useCallback((id: string | null) => {
    selectedWeatherRef.current = id;
    setSelectedWeatherId(id);
  }, []);

  const loadWeather = useCallback(async () => {
    try {
      const auth = tokenRef.current();
      const res = await fetch("/api/fire-weather", {
        cache: "no-store",
        headers: auth ? { Authorization: `Bearer ${auth}` } : {},
      });
      if (!res.ok) throw new Error(String(res.status));
      const data = await res.json();
      if (!Array.isArray(data.stations)) throw new Error("invalid station response");
      const stations = data.stations as CurrentFireWeatherStation[];
      const coverage = data.coverage?.type === "FeatureCollection" && Array.isArray(data.coverage.features)
        ? data.coverage as FireWeatherCoverage
        : { type: "FeatureCollection", features: [] } as FireWeatherCoverage;
      const display = demo ? demoFireWeather(stations, coverage) : { stations, coverage };
      setWeatherStations(display.stations);
      setWeatherCoverage(display.coverage);
      setWeatherStale(demo ? false : data.stale === true);
      setWeatherError("");
    } catch {
      setWeatherError("Fire weather observations are temporarily unavailable.");
    }
  }, [demo, tokenRef]);

  useEffect(() => {
    void loadWeather();
    if (demo) return;
    // Not while hidden: coming back re-reads it anyway.
    const timer = setInterval(() => {
      if (document.visibilityState !== "hidden") void loadWeather();
    }, WEATHER_REFRESH_MS);
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadWeather();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
    };
  }, [demo, loadWeather]);

  const selectedWeather = useMemo(
    () => selectedWeatherId ? weatherStations.find((station) => station.id === selectedWeatherId) ?? null : null,
    [selectedWeatherId, weatherStations],
  );

  return {
    weatherStations, weatherCoverage, weatherStale, weatherError, loadWeather,
    selectedWeatherId, selectedWeather, selectWeather,
    weatherStationsRef, selectedWeatherRef,
  };
}

export type FireWeather = ReturnType<typeof useFireWeather>;
