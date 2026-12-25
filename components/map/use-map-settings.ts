"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { nextWeatherMode, type WeatherMode } from "@/lib/map-weather";
import { makeChime, type Chime } from "./chime";
import type { BaseMap } from "./style";

// What this device has chosen — window, layers, basemap, sound — and where it
// is remembered.

// The windows offered, and the one a first visit gets. Four hours is a shift's
// worth of traffic: long enough that a quiet afternoon still has something on
// it, short enough that what's there is current.
export const WINDOWS = [1, 4, 12, 24] as const;
export const DEFAULT_WINDOW = 4;

const STORE = {
  window: "belterhub.map.window",
  heat: "belterhub.map.heat",
  weather: "belterhub.map.fire-weather",
  sound: "belterhub.map.sound",
  basemap: "belterhub.map.basemap",
};

function readFlag(key: string, fallback: boolean): boolean {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : raw === "1";
  } catch {
    return fallback;
  }
}

function writeSetting(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    // A device that can't persist a preference still gets it for this session.
  }
}

export function useMapSettings() {
  const [hours, setHours] = useState<number>(DEFAULT_WINDOW);
  const [heat, setHeat] = useState(true);
  const [weatherMode, setWeatherMode] = useState<WeatherMode>("fdr");
  const [sound, setSound] = useState(false);
  const [basemap, setBasemap] = useState<BaseMap>("dark");
  const soundRef = useRef(false);
  const heatRef = useRef(true);
  const weatherModeRef = useRef<WeatherMode>("fdr");
  const chimeRef = useRef<Chime | null>(null);

  useEffect(() => { soundRef.current = sound; }, [sound]);
  useEffect(() => { heatRef.current = heat; }, [heat]);
  useEffect(() => { weatherModeRef.current = weatherMode; }, [weatherMode]);

  // Restore what this device chose last time. In an effect rather than in the
  // useState initialiser so the server and the first client render agree.
  useEffect(() => {
    try {
      const saved = Number(localStorage.getItem(STORE.window));
      if (WINDOWS.includes(saved as (typeof WINDOWS)[number])) setHours(saved);
      const style = localStorage.getItem(STORE.basemap);
      if (style === "dark" || style === "satellite") setBasemap(style);
      const savedWeather = localStorage.getItem(STORE.weather);
      if (savedWeather === "off" || savedWeather === "fdr" || savedWeather === "fbi") {
        setWeatherMode(savedWeather);
      }
    } catch {
      // Unavailable storage — the defaults are good ones.
    }
    setHeat(readFlag(STORE.heat, true));
    setSound(readFlag(STORE.sound, false));
  }, []);

  // Sound restored from last time has had no tap to unlock it, so the button
  // would say "On" over a silent map. The first tap or key press anywhere does.
  useEffect(() => {
    if (!sound || chimeRef.current) return;
    const onGesture = () => {
      chimeRef.current ??= makeChime();
      chimeRef.current.unlock();
      stop();
    };
    const stop = () => {
      document.removeEventListener("click", onGesture);
      document.removeEventListener("keydown", onGesture);
    };
    document.addEventListener("click", onGesture);
    document.addEventListener("keydown", onGesture);
    return stop;
  }, [sound]);

  // Browsers allow a page only so many audio contexts; give this one back.
  useEffect(() => () => {
    chimeRef.current?.close();
    chimeRef.current = null;
  }, []);

  const chime = useCallback(() => {
    if (soundRef.current) chimeRef.current?.ring();
  }, []);

  function toggleSound() {
    const next = !sound;
    setSound(next);
    writeSetting(STORE.sound, next ? "1" : "0");
    if (next) {
      // This click is the gesture that lets a browser make a noise later, so the
      // chime is built (and demonstrated) right here.
      chimeRef.current ??= makeChime();
      chimeRef.current.ring();
    }
  }

  function cycleWeather() {
    const next = nextWeatherMode(weatherMode);
    weatherModeRef.current = next;
    setWeatherMode(next);
    writeSetting(STORE.weather, next);
  }

  function chooseHours(next: number) {
    setHours(next);
    writeSetting(STORE.window, String(next));
  }

  function toggleHeat() {
    setHeat(!heat);
    writeSetting(STORE.heat, heat ? "0" : "1");
  }

  function toggleBasemap() {
    const next: BaseMap = basemap === "dark" ? "satellite" : "dark";
    setBasemap(next);
    writeSetting(STORE.basemap, next);
  }

  return {
    hours, heat, weatherMode, sound, basemap,
    heatRef, weatherModeRef,
    chime, toggleSound, cycleWeather, chooseHours, toggleHeat, toggleBasemap,
  };
}

export type MapSettings = ReturnType<typeof useMapSettings>;
