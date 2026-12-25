"use client";

import { WINDOWS, type MapSettings } from "./use-map-settings";

// The buttons floating over the map: the window picker and the tool stack.
export default function MapControls({
  settings: { hours, heat, weatherMode, sound, basemap, cycleWeather, toggleHeat, toggleBasemap, toggleSound },
  demo,
  jobs,
  loading,
  onChooseWindow,
  onFit,
}: {
  settings: MapSettings;
  demo: boolean;
  jobs: number;
  /** Still waiting on the first page, with nothing on the map to count. */
  loading: boolean;
  onChooseWindow: (hours: number) => void;
  onFit: () => void;
}) {
  return (
    <>
      {/* Window picker — the one control that changes what the map is *of*,
          so it sits alone at the top rather than in the tool stack. */}
      <div className="map-hud" role="group" aria-label="Time window">
        {WINDOWS.map((w) => (
          <button
            key={w}
            type="button"
            className={`map-chip${hours === w ? " on" : ""}`}
            aria-pressed={hours === w}
            onClick={() => onChooseWindow(w)}
          >
            {w}h
          </button>
        ))}
        <span className="map-count" aria-live="polite">
          {loading
            ? "Loading…"
            : `${jobs} ${jobs === 1 ? "job" : "jobs"}`}
        </span>
      </div>

      <div className="map-tools">
        <button
          type="button"
          className={`map-tool fire${weatherMode !== "off" ? " on" : ""}`}
          aria-label={`${demo ? "Synthetic" : "Live"} fire weather observations: ${weatherMode === "off" ? "off" : weatherMode.toUpperCase()}. Activate to show the next mode.`}
          aria-pressed={weatherMode !== "off"}
          title={
            weatherMode === "fdr"
              ? `${demo ? "Synthetic" : "Live"} fire weather observations — AFDRS view. Click for numerical FBI.`
              : weatherMode === "fbi"
                ? `${demo ? "Synthetic" : "Live"} fire weather observations — numerical FBI. Click to turn off.`
                : `${demo ? "Synthetic" : "Live"} fire weather observations — off. Click for AFDRS view.`
          }
          onClick={cycleWeather}
        >
          <svg
            className="map-tool-icon weather-tower-icon"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle cx="12" cy="6" r="1.5" />
            <circle cx="5.5" cy="4" r="1.5" />
            <circle cx="18.5" cy="4" r="1.5" />
            <path d="M10.6 5.6 7 4.5M13.4 5.6 17 4.5M12 7.5V21M8.5 21 12 11l3.5 10M9.7 17h4.6" />
          </svg>
        </button>
        <button
          type="button"
          className={`map-tool${heat && weatherMode === "off" ? " on" : ""}`}
          aria-pressed={heat}
          title={weatherMode === "off"
            ? "Incident density heat map"
            : "Incident density heat map (hidden while fire weather is displayed)"}
          onClick={toggleHeat}
        >
          Jobs
        </button>
        <button
          type="button"
          className={`map-tool${basemap === "satellite" ? " on" : ""}`}
          aria-pressed={basemap === "satellite"}
          title="Satellite imagery"
          onClick={toggleBasemap}
        >
          Sat
        </button>
        <button type="button" className="map-tool" title="Frame everything on the map" onClick={onFit}>
          Fit
        </button>
        <button
          type="button"
          className={`map-tool${sound ? " on" : ""}`}
          aria-pressed={sound}
          title={sound ? "Chime on a new job — on" : "Chime on a new job — off"}
          onClick={toggleSound}
        >
          {sound ? "♪ On" : "♪ Off"}
        </button>
      </div>
    </>
  );
}
