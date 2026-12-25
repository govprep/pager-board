"use client";

import dynamic from "next/dynamic";
import { typeClass, type Entry } from "@/lib/entries";
import { googleMapsHref, openInMaps } from "@/lib/map-links";
import { fmtTime as fmt, relativeAge } from "@/lib/time";
import { unitMatches } from "./job-search";
import UnitBadge from "./UnitBadge";

const IncidentMap = dynamic(() => import("@/components/IncidentMap"), {
  ssr: false,
  loading: () => <div className="map-fallback" role="status">Loading map…</div>,
});

export default function DetailsPanel({ entry, search, hidden }: { entry: Entry; search: string; hidden: boolean }) {
  const { inc, units } = entry;
  return (
    <div className="modal-body" id="incident-details-panel" role="tabpanel" aria-labelledby="incident-details-tab" tabIndex={0} hidden={hidden}>
      <div className="modal-field">
        <span className="modal-label">Incident Type</span>
        {inc.type
          ? <span className={`type-tag ${typeClass(inc.type)}`}>{inc.type.toUpperCase()}</span>
          : <span className="dim">—</span>}
      </div>

      {inc.fireWeather && (
        <div className="modal-field">
          <span className="modal-label">Fire Behaviour Index</span>
          <span className="modal-value">
            {/* The fuel model only ("Forest"), not the full vegetation
                name — this is the one-line summary, and the Weather tab
                carries the long form. */}
            {inc.fireWeather.primaryFbi} primary
            {inc.fireWeather.primaryFuelModel && ` (${inc.fireWeather.primaryFuelModel})`}
            {" / "}
            {inc.fireWeather.secondaryFbi} secondary
            {inc.fireWeather.secondaryFuelModel && ` (${inc.fireWeather.secondaryFuelModel})`}
            <span className="dim"> — {inc.fireWeather.stationName} ({inc.fireWeather.distanceKm} km)</span>
            <span className="dim">
              {" "}· observation {relativeAge(inc.fireWeather.observedAt)} old ({fmt(inc.fireWeather.observedAt)})
            </span>
          </span>
        </div>
      )}

      <div className="modal-field">
        <span className="modal-label">Address</span>
        <div className="addr-cell">
          <span className="modal-value">{inc.location || <span className="dim">—</span>}</span>
          {inc.coords && (
            <a
              className="map-link"
              href={googleMapsHref(inc.coords)}
              onClick={(e) => openInMaps(e, inc.coords!)}
              target="_blank"
              rel="noopener noreferrer"
            >
              ↗ Maps
            </a>
          )}
        </div>
      </div>

      <div className="modal-field">
        <span className="modal-label">Resources Paged</span>
        <div className="cs-cell">
          {units.length > 0
            ? units.map(u => <UnitBadge key={u.name} unit={u} match={unitMatches(u.name, search)} />)
            : <span className="dim">—</span>}
        </div>
      </div>

      {(inc.coords || inc.location) && (
        <div className="modal-field">
          <span className="modal-label">Map</span>
          <IncidentMap coords={inc.coords} address={inc.location} />
        </div>
      )}
    </div>
  );
}
