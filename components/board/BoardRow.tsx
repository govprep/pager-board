import { splitAddress, typeClass, type Entry } from "@/lib/entries";
import { googleMapsHref, openInMaps } from "@/lib/map-links";
import { fmtTime as fmt, relativeAge } from "@/lib/time";
import { fuelSuffix } from "./fuel";
import { unitMatches } from "./job-search";
import UnitBadge from "./UnitBadge";
import { flashKey, type FlashKind } from "./use-flash";

/** One job. At phone widths its cells become a card, placed by position. */
export default function BoardRow({
  entry,
  search,
  flashing,
  onOpen,
}: {
  entry: Entry;
  /** The current search, for highlighting the units it matches. */
  search: string;
  flashing: ReadonlyMap<string, FlashKind>;
  onOpen: (entry: Entry) => void;
}) {
  const { key, inc: i, units } = entry;
  const tc = typeClass(i.type);
  const { street, locality } = splitAddress(i.location);
  const flash = flashing.get(key);
  const open = i.incidentNo ? () => onOpen(entry) : undefined;
  return (
    <tr
      className={`data-row${open ? " clickable" : ""}${
        flash === "arrived" || flash === "changed" ? ` ${flash}` : ""
      }`}
      onClick={open ? (e) => {
        // A drag that ended up selecting the address was a read,
        // not a tap — don't answer it by throwing a card over the
        // thing being read.
        if (!window.getSelection()?.isCollapsed) return;
        // Let a real control inside the row do its own job.
        if ((e.target as HTMLElement).closest("a, button")) return;
        open();
      } : undefined}
    >
      <td>
        {i.incidentNo
          ? <button className="inc-link" onClick={open} aria-label={`Open incident ${i.incidentNo}`}>{i.incidentNo}</button>
          : <span className="dim">—</span>}
      </td>
      <td>
        <span className="time-cell">{fmt(i.receivedAt)}</span>
      </td>
      <td>
        {i.type
          ? <span className={`type-tag ${tc}`} title={i.type}>{i.type.toUpperCase()}</span>
          : <span className="dim">—</span>}
      </td>
      <td>
        {/* No dash placeholder here, unlike the other columns —
            this only applies to a small slice of jobs, and a
            "—" on every AFA/MVA/structure fire would just be
            noise repeated down the whole board. */}
        {i.fireWeather && (
          <span
            className="fbi-tag"
            title={[
              // Which half of the badge is which — the column
              // is too narrow to say so, and the pair of fuels
              // differs from station to station.
              `${i.fireWeather.primaryFbi} primary${fuelSuffix(i.fireWeather.primaryFuelModel)}`,
              `${i.fireWeather.secondaryFbi} secondary${fuelSuffix(i.fireWeather.secondaryFuelModel)}`,
              `${i.fireWeather.stationName} · ${i.fireWeather.distanceKm} km away`,
              `observation ${relativeAge(i.fireWeather.observedAt)} old`,
            ].join("\n")}
          >
            {i.fireWeather.primaryFbi} / {i.fireWeather.secondaryFbi}
          </span>
        )}
      </td>
      <td>
        <div className="cs-cell">
          {units.length > 0
            ? units.map(u => (
                <UnitBadge
                  key={u.name}
                  unit={u}
                  match={unitMatches(u.name, search)}
                  flash={flashing.get(flashKey(key, u.name)) === "added"}
                />
              ))
            : <span className="dim">—</span>}
        </div>
      </td>
      <td>
        <div className="addr-cell">
          {/* Text and the Maps chip are siblings so the chip is
              a fixed-size block rather than another wrapping
              word — a long address wraps inside its own box
              instead of pushing the chip onto a line of its
              own. The chip follows the text rather than holding
              the far edge: this column now runs to the end of
              the window, and pinning it right would strand it
              half a screen from the address it belongs to. */}
          <div className="addr-text">
            {i.location ? (
              <>
                <span className="street">{street || i.location}</span>
                {locality && <span className="locality">{locality}</span>}
              </>
            ) : (
              <span className="dim">—</span>
            )}
          </div>
          {i.coords && (
            <a
              className="map-link"
              href={googleMapsHref(i.coords)}
              onClick={(e) => openInMaps(e, i.coords!)}
              target="_blank"
              rel="noopener noreferrer"
            >
              ↗ Maps
            </a>
          )}
        </div>
      </td>
    </tr>
  );
}
