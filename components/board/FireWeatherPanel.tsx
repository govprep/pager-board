import type { FireWeather } from "@/lib/types";
import { fmtTime as fmt, relativeAge } from "@/lib/time";
import { fuelLabel } from "./fuel";

// The nearest station's full reading — everything Details only summarises as
// one FBI line. A plain read: nothing here is fetched (it rides in on the
// incident row already), so unlike Messages there's no loading state.
export default function FireWeatherPanel({ fw }: { fw: FireWeather }) {
  const primaryFuel = fuelLabel(fw.primaryFuelModel, fw.primaryFuelName);
  const secondaryFuel = fuelLabel(fw.secondaryFuelModel, fw.secondaryFuelName);
  return (
    <div className="modal-body">
      <div className="modal-field">
        <span className="modal-label">Station</span>
        <span className="modal-value">
          {fw.stationName} <span className="dim">({fw.distanceKm} km away)</span>
        </span>
      </div>
      <div className="modal-field">
        <span className="modal-label">Observed</span>
        <span className="modal-value">
          {fmt(fw.observedAt)} <span className="dim">({relativeAge(fw.observedAt)} ago)</span>
        </span>
      </div>
      {/* Split across two rows rather than "23 / 7" on one. The pair is two
          fuels at this one station, and which fuel is which changes with where
          the station is — so the number is only actionable next to the country
          it describes. */}
      <div className="modal-field">
        <span className="modal-label">Primary FBI</span>
        <span className="modal-value">
          {fw.primaryFbi}
          {primaryFuel && <span className="dim"> — {primaryFuel}</span>}
        </span>
      </div>
      <div className="modal-field">
        <span className="modal-label">Secondary FBI</span>
        <span className="modal-value">
          {fw.secondaryFbi}
          {secondaryFuel && <span className="dim"> — {secondaryFuel}</span>}
        </span>
      </div>
      <div className="modal-field">
        <span className="modal-label">Temperature</span>
        <span className="modal-value">
          {fw.tempC != null ? `${fw.tempC}°C` : <span className="dim">—</span>}
        </span>
      </div>
      <div className="modal-field">
        <span className="modal-label">Humidity</span>
        <span className="modal-value">
          {fw.humidityPct != null ? `${fw.humidityPct}%` : <span className="dim">—</span>}
        </span>
      </div>
      <div className="modal-field">
        <span className="modal-label">Wind</span>
        <span className="modal-value">
          {fw.windSpdKmh != null ? (
            <>
              {fw.windDir} {fw.windSpdKmh} km/h
              {fw.windGustKmh != null && <span className="dim"> (gusting {fw.windGustKmh} km/h)</span>}
            </>
          ) : (
            <span className="dim">—</span>
          )}
        </span>
      </div>
    </div>
  );
}
