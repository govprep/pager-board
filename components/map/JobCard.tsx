"use client";

import { useEffect, useRef } from "react";
import Link from "next/link";
import { splitAddress, typeClass } from "@/lib/entries";
import type { Placed } from "@/lib/map-features";
import { googleMapsHref, openInMaps } from "@/lib/map-links";
import { fmtTime as fmt, relativeAge } from "@/lib/time";

// The mini card a marker opens: enough to decide whether this is the job you
// were looking for, and a way through to the board's full record of it.
//
// On a phone it's a bottom sheet — thumbs are at the bottom of the screen and
// the top half of the map is the part worth keeping visible. On a pointer it
// floats over the bottom-left corner. Both are the same markup; globals.css
// decides which.
//
// `auto` marks a card nobody asked for: a job has just been paged and this
// opened itself to say what it is. Such a card fades out on its own (see
// CARD_AUTO_MS in use-job-card.ts and the `.map-card.auto` animation), doesn't take keyboard focus
// away from whatever had it, and stops being automatic the moment it's touched
// — a card that vanished mid-read would be worse than one that never opened.
export default function JobCard({
  placed,
  now,
  auto,
  joined,
  onKeep,
  onClose,
}: {
  placed: Placed;
  now: number;
  auto: boolean;
  /** Resources that have just been added to this job — they blink blue. */
  joined: ReadonlySet<string>;
  onKeep: () => void;
  onClose: () => void;
}) {
  const { entry, precision, place } = placed;
  const { inc, units } = entry;
  const { street, locality } = splitAddress(inc.location);
  const card = useRef<HTMLDivElement>(null);

  // Deliberately not components/use-dialog.ts, which traps focus: this card is
  // not modal. The map behind it stays live — panning it, or opening another
  // marker, is the normal way to use the two together — so all it takes is the
  // focus (for a keyboard) and Escape (for everyone).
  useEffect(() => {
    if (!auto) card.current?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  // `auto` is read once, when the card opens: a card that has since been kept
  // must not re-run this and grab the focus on its way past.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [onClose]);

  return (
    <div
      ref={card}
      role="dialog"
      aria-label={`Incident ${inc.incidentNo || "details"}`}
      tabIndex={-1}
      className={`map-card${auto ? " auto" : ""}`}
      onPointerDown={onKeep}
      onMouseEnter={onKeep}
      onFocus={onKeep}
    >
      <div className="map-card-head">
        <div className="map-card-title">
          {inc.type ? (
            <span className={`type-tag ${typeClass(inc.type)}`}>{inc.type.toUpperCase()}</span>
          ) : (
            <span className="type-tag default">INCIDENT</span>
          )}
          <span className="map-card-inc">{inc.incidentNo}</span>
        </div>
        <button className="modal-close" onClick={onClose} aria-label="Close">×</button>
      </div>

      <div className="map-card-body">
        <div className="map-card-when">
          <span className="time-cell">{fmt(inc.receivedAt)}</span>
          <span className="dim">· paged {relativeAge(inc.receivedAt, now)} ago</span>
        </div>

        {/* The address, when the page carried one, is shown whether or not it
            is what the pin was placed by — it's the most precise thing anyone
            has. What the *pin* is worth is said underneath it. */}
        <div className="map-card-where">
          {inc.location ? (
            <>
              <span className="street">{street || inc.location}</span>
              {locality && <span className="locality">{locality}</span>}
            </>
          ) : (
            <span className="street">{place}</span>
          )}
          {precision !== "exact" && (
            <span className="map-card-approx">
              {precision === "station"
                ? `Approximate — this page carried no address, so the pin is on ${place}, the responding station's suburb.`
                : `Approximate — this page carried no coordinates, so the pin is on ${place}. It moves as soon as a page carrying them arrives.`}
            </span>
          )}
        </div>

        {units.length > 0 && (
          <div className="cs-cell">
            {units.map((u) => (
              <span
                key={u.name}
                className={`badge${u.stopped ? " stopped" : ""}${joined.has(u.name) ? " added" : ""}`}
                title={
                  u.stopped
                    ? "Stood down — stand-down received for this resource"
                    : joined.has(u.name)
                      ? "Just added to this incident"
                      : undefined
                }
              >
                {u.name}
              </span>
            ))}
          </div>
        )}

        <div className="map-card-actions">
          <a
            className="map-link"
            href={googleMapsHref(placed.coords)}
            onClick={(e) => openInMaps(e, placed.coords)}
            target="_blank"
            rel="noopener noreferrer"
          >
            ↗ Maps
          </a>
          {inc.incidentNo && (
            <Link className="map-link" href={`/?incident=${encodeURIComponent(inc.incidentNo)}`}>
              Full details
            </Link>
          )}
        </div>
      </div>
    </div>
  );
}
