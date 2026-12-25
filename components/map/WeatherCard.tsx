"use client";

import type { CurrentFireWeatherStation } from "@/lib/fire-weather-observations";
import { fuelName, ratingFor, ratingForFbi } from "@/lib/map-weather";
import { fmtTime as fmt, relativeAge } from "@/lib/time";

function valueOrDash(value: number | null, suffix: string): React.ReactNode {
  return value == null ? <span className="dim">—</span> : `${value}${suffix}`;
}

export default function WeatherCard({
  station,
  now,
  snapshotStale,
  synthetic,
  onClose,
}: {
  station: CurrentFireWeatherStation;
  now: number;
  snapshotStale: boolean;
  synthetic: boolean;
  onClose: () => void;
}) {
  const rating = ratingFor(station.maxFdr);

  return (
    <div
      role="dialog"
      aria-label={`${synthetic ? "Synthetic" : "Live"} fire weather observation at ${station.name}`}
      className="map-weather-card"
    >
      <div className="map-card-head">
        <div className="weather-card-title">
          <span className="modal-inc">{station.name}</span>
          {rating && (
            <span
              className="weather-rating"
              style={{ backgroundColor: rating.color, color: station.maxFdr === 4 ? "#fff" : "#080808" }}
            >
              {rating.name} · FBI {station.maxFbi}
            </span>
          )}
        </div>
        <button className="modal-close" onClick={onClose} aria-label="Close weather observation">×</button>
      </div>

      <div className="weather-card-body">
          <div className="modal-field">
            <span className="modal-label">Observed</span>
            <span className="modal-value">
              {fmt(station.observedAt)} <span className="dim">({relativeAge(station.observedAt, now)} ago)</span>
            </span>
            {(snapshotStale || station.olderThan30Min || station.incomplete) && (
              <span className="weather-quality" role="status">
                {snapshotStale && "The stored station snapshot is older than 30 minutes."}
                {snapshotStale && (station.olderThan30Min || station.incomplete) && " "}
                {station.olderThan30Min && "BOM marks this observation as older than 30 minutes."}
                {station.olderThan30Min && station.incomplete && " "}
                {station.incomplete && "BOM marks this observation as incomplete."}
              </span>
            )}
          </div>

          <div className="weather-reading-grid">
            <div className="modal-field">
              <span className="modal-label">Temperature</span>
              <span className="modal-value">{valueOrDash(station.tempC, "°C")}</span>
            </div>
            <div className="modal-field">
              <span className="modal-label">Relative humidity</span>
              <span className="modal-value">{valueOrDash(station.humidityPct, "%")}</span>
            </div>
            <div className="modal-field">
              <span className="modal-label">Wind</span>
              <span className="modal-value">
                {station.windSpdKmh == null
                  ? <span className="dim">—</span>
                  : `${station.windSpdKmh} km/h`}
              </span>
            </div>
            <div className="modal-field">
              <span className="modal-label">Wind gust</span>
              <span className="modal-value">{valueOrDash(station.windGustKmh, " km/h")}</span>
            </div>
            <div className="modal-field">
              <span className="modal-label">Direction</span>
              <span className="modal-value">{station.windDir ?? <span className="dim">—</span>}</span>
            </div>
          </div>

          <div className="weather-fuels">
            {[station.primary, station.secondary].map((fuel) => {
              const fuelRating = ratingForFbi(fuel.fbi);
              const isMax = station.maxFuel === fuel.slot;
              return (
                <div key={fuel.slot} className={`weather-fuel${isMax ? " max" : ""}`}>
                  <div className="weather-fuel-head">
                    <span className="modal-label">{fuel.slot === "primary" ? "Fuel type 1" : "Fuel type 2"}</span>
                    {isMax && <span className="weather-max">Map maximum</span>}
                  </div>
                  <span className="modal-value">{fuelName(fuel)}</span>
                  <span className="weather-fbi-value">
                    FBI {fuel.fbi ?? "—"}
                    {fuelRating && <span style={{ color: fuelRating.color }}> · {fuelRating.name}</span>}
                  </span>
                </div>
              );
            })}
          </div>

          {station.maxFbi == null && (
            <p className="weather-quality">No FBI is available for either fuel at this station, so it does not colour the heat surface.</p>
          )}
      </div>
    </div>
  );
}
