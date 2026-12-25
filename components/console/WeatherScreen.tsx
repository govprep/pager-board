import type { ReactNode } from "react";
import { restOfDay } from "@/lib/console/rest-of-day";
import type { DashboardData } from "@/lib/console/types";
import { FeedStatus, stamp } from "./parts";
import WeatherMap from "./WeatherMap";

const COMPASS = ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"];
const compass = (degrees: number | null) => degrees == null ? "—" : COMPASS[Math.round((degrees % 360 + 360) % 360 / 22.5) % 16];
const whole = (value: number | null | undefined, unit = "") => value == null ? "—" : `${Math.round(value)}${unit}`;
const above = (value: number | null | undefined, limit: number) => value != null && value > limit;
const below = (value: number | null | undefined, limit: number) => value != null && value < limit;

function Metric({ label, value, note, tone = "" }: { label: string; value: string; note: ReactNode; tone?: string }) {
  return <div className={`metric ${tone}`}><span>{label}</span><strong>{value}</strong><span>{note}</span></div>;
}

export default function WeatherScreen({ data, now }: { data: DashboardData; now: number }) {
  const seen = data.observation.data;
  const { high, humidityLow, wind, gust, rain } = restOfDay(data.weatherForecast.data, now);
  const warn = (on: boolean) => on ? "warn" : "";
  return (
    <div className="weather-screen">
      <section className="console-panel conditions">
        <header><h2>{data.station.observationName}</h2><FeedStatus feed={data.observation} now={now} prefix="Observed" /></header>
        <div className="metrics">
          <Metric label="Temperature" value={whole(seen?.temperature, "°")} note={`Feels ${whole(seen?.apparent, "°")}`} tone={warn(above(seen?.temperature, 30))} />
          <Metric label="Humidity" value={whole(seen?.humidity, "%")} note={below(seen?.humidity, 30) ? "Dry air" : "Relative"} tone={warn(below(seen?.humidity, 30))} />
          <Metric label="Wind" value={whole(seen?.windKmh, " km/h")} note={`${seen?.windDirection ?? "—"} · gust ${whole(seen?.gustKmh)}`} tone={warn(above(seen?.windKmh, 30) || above(seen?.gustKmh, 30))} />
          <Metric label="Rain" value={seen?.rainSince9am == null ? "—" : `${seen.rainSince9am.toFixed(1)} mm`} note="Since 9 am" />
        </div>
        <header><h2>Rest of today · Picton</h2><FeedStatus feed={data.weatherForecast} now={now} prefix="Checked" /></header>
        <div className="metrics">
          <Metric label="High" value={whole(high?.value, "°")} note={stamp(high?.time, now)} tone={warn(above(high?.value, 30))} />
          <Metric label="Humidity low" value={whole(humidityLow?.value, "%")} note={stamp(humidityLow?.time, now)} tone={warn(below(humidityLow?.value, 30))} />
          <Metric label="Wind peak" value={whole(wind?.value, " km/h")}
            note={<>{compass(wind?.direction ?? null)} · {stamp(wind?.time, now)}<br />Gust {whole(gust?.value)} · {stamp(gust?.time, now)}</>}
            tone={warn(above(wind?.value, 30) || above(gust?.value, 30))} />
          <Metric label="Rain left" value={rain == null ? "—" : `${rain.toFixed(1)} mm`} note="To midnight" tone={rain != null && rain >= 1 ? "wet" : ""} />
        </div>
        <p className="console-note">Amber: over 30°, under 30% humidity, or wind or gusts over 30 km/h. Observed by BoM, forecast by Open-Meteo.</p>
      </section>
      <WeatherMap station={data.station} now={now} />
    </div>
  );
}
