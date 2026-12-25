"use client";

// The console: a station's wall display. What the RFS has declared, what is
// burning and what the weather is doing, a screen at a time, turning its own
// pages. The board answers "what were we paged for"; this is everything around it.
//
// The parts are in components/console/; the decisions that need no React are
// lib/console/. Everything here comes from /api/console, never from a pager.

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import Logo from "@/components/Logo";
import Clock from "@/components/Clock";
import AreaScreen from "@/components/console/AreaScreen";
import DistrictScreen from "@/components/console/DistrictScreen";
import FireScreen from "@/components/console/FireScreen";
import { AlertIcon, FeedStatus } from "@/components/console/parts";
import { useConsoleSettings } from "@/components/console/use-console-settings";
import { useDashboard } from "@/components/console/use-dashboard";
import WeatherScreen from "@/components/console/WeatherScreen";
import { areas } from "@/lib/console/areas";
import { advancePlayback, alertKind, alertLabel, incidentScrollDuration, incidentScrollPosition, type Screen } from "@/lib/console/display";
import { incidentsIn } from "@/lib/console/ratings";
import { areaPages, PER_PAGE, SCREENS, SECONDS } from "@/lib/console/settings";

const URGENT_MS = 6_000;

export default function ConsoleView() {
  const [now, setNow] = useState(() => Date.now());
  const { area, district, seconds, playback, setPlayback, show, chooseArea, chooseDistrict, chooseSeconds, pinned, choosePage } = useConsoleSettings();
  const { data, incidents, failed } = useDashboard(now);
  const { screen, auto, elapsed } = playback;

  const pages = screen === "area" ? areaPages(area) : 1;
  const page = Math.min(pinned ?? playback.page, pages - 1);
  const shown = area.districts.slice(page * PER_PAGE, (page + 1) * PER_PAGE);
  const districtIncidents = incidentsIn(district, incidents);
  // A page stays up long enough for its longest list to have gone past.
  const longest = screen === "area" ? Math.max(...shown.map((item) => incidentsIn(item, incidents).length))
    : screen === "district" ? districtIncidents.length : 0;
  const duration = incidentScrollDuration(longest, seconds);
  const positionFor = (count: number) => incidentScrollPosition(count, elapsed, duration);

  // A page chosen by hand is the only one the rotation stops at.
  const stops = pinned === null ? pages : 1;
  const timing = useRef({ stops, duration });
  timing.current = { stops, duration };
  useEffect(() => {
    const timer = setInterval(() => {
      setNow(Date.now());
      setPlayback((state) => advancePlayback(state, timing.current.stops, timing.current.duration));
    }, 1000);
    return () => clearInterval(timer);
  }, [setPlayback]);

  const urgent = [...new Set(area.districts.flatMap((item) => incidentsIn(item, incidents)))]
    .filter((item) => ["emergency", "watch"].includes(alertKind(item.level)))
    .sort((a, b) => Number(alertKind(b.level) === "emergency") - Number(alertKind(a.level) === "emergency"));
  const warning = urgent[Math.floor(now / URGENT_MS) % urgent.length];

  // Kept once opened, so its radar is ready each time round; not loaded at all by
  // a phone that never asks for it.
  const [weatherWanted, setWeatherWanted] = useState(false);
  if (!weatherWanted && (auto || screen === "weather")) setWeatherWanted(true);

  const turn = (by: number) => choosePage((page + by + pages) % pages);

  return (
    <div className="app console-app">
      <header className="topbar">
        <div className="brand"><Logo /></div>
        <div className="topbar-spacer" />
        <Link className="back-btn" href="/" title="Back to the incident board">← Board</Link>
        <div className="topbar-status"><Clock /></div>
      </header>

      <div className="console-bar">
        <nav aria-label="Console screens">
          {(Object.keys(SCREENS) as Screen[]).map((item) => (
            <button key={item} className={screen === item ? "chip on" : "chip"} aria-pressed={screen === item} onClick={() => show(item)}>{SCREENS[item]}</button>
          ))}
        </nav>
        <div className="console-pickers">
          <select aria-label="Area" value={area.id} onChange={(e) => chooseArea(e.target.value)}>
            {areas.map((item) => <option key={item.id} value={item.id}>{item.name.replace(/^Area /, "")}</option>)}
          </select>
          <select aria-label="District" value={district.id} onChange={(e) => chooseDistrict(e.target.value)}>
            {area.districts.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
          <select aria-label="Seconds on each screen" value={seconds} onChange={(e) => chooseSeconds(Number(e.target.value))}>
            {SECONDS.map((item) => <option key={item} value={item}>{item}s</option>)}
          </select>
          <button className="chip" onClick={() => setPlayback((state) => ({ ...state, auto: !state.auto }))}>
            {auto ? "Pause" : "Rotate"}
          </button>
        </div>
      </div>
      <div className="console-progress" aria-hidden="true">
        <div style={{ transform: `scaleX(${auto ? Math.min(1, elapsed / duration) : 0})` }} />
      </div>

      {failed && <div className="feed-error" role="alert">Connection lost. Retrying every minute; what&apos;s shown may be out of date.</div>}
      {warning && (
        <button className={`urgent level-${alertKind(warning.level)}`} onClick={() => {
          const home = area.districts.find((item) => incidentsIn(item, [warning]).length);
          if (home) chooseDistrict(home.id);
        }}>
          <AlertIcon kind={alertKind(warning.level)} />
          <strong>{alertLabel(warning.level)}</strong>
          <span>{warning.title}</span>
          {urgent.length > 1 && <span>{urgent.indexOf(warning) + 1}/{urgent.length}</span>}
        </button>
      )}

      <main className="console-main">
        {!data ? (
          <p className="console-empty" role="status">{failed ? "The console's feeds can't be reached." : "Loading the console…"}</p>
        ) : (
          <>
            {(screen === "area" || screen === "district") && (
              <div className="console-title">
                <h1>{screen === "area" ? area.name.replace(/^Area /, "") : district.name}</h1>
                <FeedStatus feed={data.rfsIncidents} now={now} prefix="RFS incidents checked" />
                {pages > 1 && (
                  <div className="console-pages">
                    {pinned !== null && <button className="chip" onClick={() => choosePage(null)}>Show all pages</button>}
                    <button className="chip" onClick={() => turn(-1)} aria-label="Previous districts">‹</button>
                    <span>{page + 1}/{pages}</span>
                    <button className="chip" onClick={() => turn(1)} aria-label="Next districts">›</button>
                  </div>
                )}
              </div>
            )}
            {screen === "area" && (
              <AreaScreen districts={shown} data={data} incidents={incidents} now={now} rolling={auto} positionFor={positionFor} onPick={chooseDistrict} />
            )}
            {screen === "district" && (
              <DistrictScreen district={district} data={data} incidents={districtIncidents} now={now} rolling={auto} position={positionFor(districtIncidents.length)} />
            )}
            {screen === "fire" && <FireScreen data={data} now={now} />}
            {weatherWanted && <div className="weather-keep" hidden={screen !== "weather"}><WeatherScreen data={data} now={now} /></div>}
          </>
        )}
      </main>
    </div>
  );
}
