"use client";

import { useState } from "react";
import { NO_FILTERS, filterNames, type Agency, type BoardFilters, type BoardView } from "./board-view";
import type { MyAreas } from "./use-my-areas";

const VIEWS: { key: BoardView; label: string }[] = [
  { key: "all", label: "All" },
  { key: "mine", label: "My areas" },
];
const AGENCIES: { key: Agency; label: string }[] = [
  { key: "any", label: "All agencies" },
  { key: "other", label: "RFS and others" },
  { key: "frnsw", label: "FRNSW" },
];

/** Which jobs are listed, and what that leaves out. */
export default function ViewBar({
  view,
  onView,
  filters,
  onFilters,
  hidden,
}: {
  view: BoardView;
  onView: (view: BoardView) => void;
  filters: BoardFilters;
  onFilters: (filters: BoardFilters) => void;
  /** "3 more outside your areas in the last hour", or "". */
  hidden: string;
}) {
  const [open, setOpen] = useState(false);
  const on = filterNames(filters);
  return (
    <section className="viewbar" aria-label="Choose which jobs are shown">
      <div className="viewbar-row">
        <div className="segmented" role="group" aria-label="View">
          {VIEWS.map(({ key, label }) => (
            <button key={key} aria-pressed={view === key} onClick={() => onView(key)}>{label}</button>
          ))}
        </div>
        <button className="filter-btn" aria-expanded={open} aria-controls="board-filters" onClick={() => setOpen(!open)}>
          Filter{on.length > 0 && ` (${on.length} on)`}
          <span className="filter-caret" aria-hidden="true">▾</span>
        </button>
      </div>

      <div className="filter-panel" id="board-filters" hidden={!open}>
        <div className="filter-group" role="group" aria-label="Agency">
          {AGENCIES.map(({ key, label }) => (
            <button key={key} className={`chip${filters.agency === key ? " on" : ""}`} aria-pressed={filters.agency === key}
              onClick={() => onFilters({ ...filters, agency: key })}>{label}</button>
          ))}
        </div>
        <button className={`chip${filters.hideStoodDown ? " on" : ""}`} aria-pressed={filters.hideStoodDown}
          onClick={() => onFilters({ ...filters, hideStoodDown: !filters.hideStoodDown })}>
          Hide stood down
        </button>
      </div>

      {(on.length > 0 || hidden) && (
        <div className="view-note">
          <span>
            {on.length > 0 && <>Filter on: {on.join(", ")}. </>}
            {hidden && <strong>{hidden}</strong>}
          </span>
          {on.length > 0 && <button className="chip" onClick={() => onFilters(NO_FILTERS)}>Clear filter</button>}
          {hidden && view === "mine" && <button className="chip" onClick={() => onView("all")}>Show all</button>}
        </div>
      )}
    </section>
  );
}

/** Why "My areas" is showing every job. */
export function AreasNotice({ areas, onChoose }: { areas: MyAreas; onChoose: () => boolean }) {
  const [unable, setUnable] = useState(false);
  if (areas.status === "loading") return <div className="open-notice" role="status">Checking your areas…</div>;
  if (areas.status === "error") {
    return (
      <div className="open-notice" role="alert">
        <span>Couldn&apos;t load your areas, so every job is shown.</span>
        <button className="chip" onClick={areas.reload}>Retry</button>
      </div>
    );
  }
  return (
    <div className="open-notice">
      <span>
        {unable
          ? "Areas are part of alert settings, and this browser can't receive alerts. Every job is shown."
          : "This device has no areas chosen, so every job is shown. My areas uses the areas in your alert settings, so choosing some also turns alerts on for them."}
      </span>
      {!unable && <button className="chip" onClick={() => setUnable(!onChoose())}>Choose areas</button>}
    </div>
  );
}
