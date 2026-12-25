"use client";

// The live map — every job paged in the last few hours, where it happened.
//
// The board answers "what is running"; this answers "where". It is the same
// data, reconciled the same way (lib/entries.ts), on the same Realtime socket:
// a page lands here the moment it lands there.
//
// Two things about the traffic shape this whole file:
//
//   · Most of it is FRNSW, and a FRNSW page carries no address and no
//     coordinates — only the turnout number of the station that was sent. Those
//     jobs are placed on the station's suburb and drawn as a soft ring rather
//     than a pin, with the card saying so in words. See lib/incident-points.ts.
//   · A job is one dot, not one dot per appliance. Six brigades on one fire is
//     six rows in the table and one marker here.
//
// This file is only the shell. The parts live in components/map/ (hooks that own
// the data and the Mapbox instance, and the pieces drawn over it); the decisions
// that need neither React nor Mapbox are lib/map-*.ts.

import { useMemo, useRef } from "react";
import Link from "next/link";
import Image from "next/image";
import "mapbox-gl/dist/mapbox-gl.css";
import logo from "@/public/logo.jpg";
import EnableAlerts from "@/components/EnableAlerts";
import Clock from "@/components/Clock";
import LiveDot from "@/components/LiveDot";
import JobCard from "@/components/map/JobCard";
import MapControls from "@/components/map/MapControls";
import MapToasts from "@/components/map/MapToasts";
import WeatherCard from "@/components/map/WeatherCard";
import { useFireWeather } from "@/components/map/use-fire-weather";
import { useIncidentFeed } from "@/components/map/use-incident-feed";
import { useJobCard } from "@/components/map/use-job-card";
import { useMapSettings } from "@/components/map/use-map-settings";
import { useMapbox } from "@/components/map/use-mapbox";
import { useNewJobs } from "@/components/map/use-new-jobs";
import { usePlacedJobs } from "@/components/map/use-placed-jobs";
import { joinedForJob, lgaCounts } from "@/lib/map-jobs";
export default function LiveMap({
  getToken,
  demo = false,
}: {
  getToken: () => string | null;
  demo?: boolean;
}) {
  const token = process.env.NEXT_PUBLIC_MAPBOX_TOKEN;
  const container = useRef<HTMLDivElement>(null);
  // `getToken` is a fresh closure on every render of the gate above us, so it's
  // reached through a ref rather than through a dependency list.
  const tokenRef = useRef(getToken);
  tokenRef.current = getToken;

  // The order of these is the order their effects run in. Each may rely on the
  // ones above it having gone first; useMapbox is last because it draws the rest.
  const settings = useMapSettings();
  const { hours, weatherMode } = settings;
  const weather = useFireWeather(tokenRef, demo);
  const { weatherStale, weatherError, loadWeather, selectedWeather, selectWeather } = weather;
  const { incidents, now, live, loading, loaded, feedError, load } = useIncidentFeed(tokenRef, hours, demo);
  const { entries, placed, placedRef } = usePlacedJobs(incidents, hours, now, token);
  const card = useJobCard();
  const { selectedKey, autoCard, keepCard, closeCard } = card;
  const { toasts, freshKeys, joinedUnits } = useNewJobs(entries, loaded, card, settings.chime);
  const { mapFailed, focusJob, fitAll, refit } = useMapbox({
    token, container, settings, weather, card, placed, placedRef, now, freshKeys,
  });

  const selected = useMemo(
    () => (selectedKey ? placed.find((p) => p.entry.key === selectedKey) ?? null : null),
    [placed, selectedKey],
  );

  const lgaOptions = useMemo(() => lgaCounts(incidents), [incidents]);
  const joinedForSelected = useMemo(
    () => joinedForJob(joinedUnits, selectedKey),
    [joinedUnits, selectedKey],
  );

  function chooseWindow(next: number) {
    settings.chooseHours(next);
    // A wider window is a different question, so let it re-frame the answer.
    refit();
  }

  return (
    <div className="app map-app">
      <header className="topbar">
        <div className="brand">
          <Image src={logo} alt="BelterHub" sizes="160px" />
        </div>

        <div className="topbar-spacer" />

        <Link className="back-btn" href="/" title="Back to the incident board">
          ← Board
        </Link>

        {!demo && <EnableAlerts lgaOptions={lgaOptions} />}

        {/* One item, so a phone too narrow for a single row wraps the dot and
            the clock together rather than splitting the readout. */}
        <div className="topbar-status">
          {demo ? <span className="demo-status">Synthetic</span> : <LiveDot state={live} />}
          <Clock />
        </div>
      </header>

      {feedError && (
        <div className="feed-error" role="alert">
          {feedError}{" "}
          <button className="chip" onClick={() => void load(hours)}>Retry</button>
        </div>
      )}

      <div className="map-stage">
        {/* The canvas stays mounted even once Mapbox has reported a problem —
            the map instance holds this element, and pulling it out from under a
            live instance is its own crash. The notice covers it instead. */}
        {token && (
          <div
            ref={container}
            className="map-canvas"
            aria-label={demo ? "Map of synthetic incidents and fire weather" : "Map of recent incidents"}
          />
        )}
        {(!token || mapFailed) && (
          <div className="map-unavailable" role="status">
            <p>The map is unavailable.</p>
            <p className="dim">
              {token
                ? "Mapbox couldn't load. The board has everything the map does."
                : "No Mapbox token is configured for this deployment."}
            </p>
            <Link className="map-link" href="/">Back to the board</Link>
          </div>
        )}

        {/* Everything below floats over the map, so none of it exists without
            one. */}
        {token && !mapFailed && (
          <>
          {demo && (
            <div className="map-demo-banner" role="status">
              <strong>Synthetic data</strong>
              <span>Not live observations or incidents</span>
            </div>
          )}
          <MapControls
            settings={settings}
            demo={demo}
            jobs={entries.length}
            loading={loading && placed.length === 0}
            onChooseWindow={chooseWindow}
            onFit={fitAll}
          />

          {weatherError && weatherMode !== "off" && (
            <div className="map-weather-error" role="alert">
              {weatherError} <button onClick={() => void loadWeather()}>Retry</button>
            </div>
          )}

          <MapToasts toasts={toasts} onPick={focusJob} />

          {(selected || selectedWeather) && (
            <div className={`map-card-stack${selected && selectedWeather ? " both" : ""}`}>
              {selected && (
                // Keyed so a second job opening over the first is a new card:
                // the fade-out is CSS, and on a reused element it would carry on
                // from the first job's and hide the second early.
                <JobCard
                  key={selected.entry.key}
                  placed={selected}
                  now={now}
                  auto={autoCard}
                  joined={joinedForSelected}
                  onKeep={keepCard}
                  onClose={closeCard}
                />
              )}

              {selectedWeather && (
                <WeatherCard
                  station={selectedWeather}
                  now={now}
                  snapshotStale={weatherStale}
                  synthetic={demo}
                  onClose={() => selectWeather(null)}
                />
              )}
            </div>
          )}
        </>
        )}
      </div>
    </div>
  );
}
