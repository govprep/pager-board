"use client";

import type { Toast } from "@/lib/map-jobs";

// A job that has just been paged says so across the top, where it can't be
// missed, and opens its own card below. Tapping the banner takes the map to it.
export default function MapToasts({
  toasts,
  onPick,
}: {
  toasts: Toast[];
  onPick: (key: string) => void;
}) {
  if (toasts.length === 0) return null;
  return (
    <div className="map-toasts" role="status" aria-live="polite">
      {toasts.map((toast) => (
        <button
          key={`${toast.key}-${toast.at}`}
          type="button"
          className="map-toast"
          title="Show this job on the map"
          onClick={() => onPick(toast.key)}
        >
          <span className="map-toast-tag">NEW</span>
          <span className="map-toast-text">
            {toast.label}
            {toast.place && <span className="dim"> · {toast.place}</span>}
          </span>
        </button>
      ))}
    </div>
  );
}
