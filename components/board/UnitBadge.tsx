import type { Unit } from "@/lib/entries";

// `flash` marks a resource that has only just been added to the job (see
// use-flash.ts). The row flashes for the change as well; this badge blinks
// counter to it, so on a job already running six appliances the one that just
// joined is the one thing on the row not doing what the row is doing.
//
// `match` marks the resource the current search was for. The whole job is shown,
// so this is what says why it is in the results. An outline and an underline
// rather than another fill, because the fills already mean stood down and just
// added and a badge can be all three. It is said in words as well.
export default function UnitBadge({
  unit,
  flash = false,
  match = false,
}: {
  unit: Unit;
  flash?: boolean;
  match?: boolean;
}) {
  return (
    <span
      className={`badge${unit.stopped ? " stopped" : ""}${flash ? " added" : ""}${match ? " match" : ""}`}
      title={
        unit.stopped
          ? "Stood down — stand-down received for this resource"
          : flash
            ? "Just added to this incident"
            : match
              ? "Matches your search"
              : undefined
      }
    >
      {unit.name}
      {unit.stopped && <span className="sr-only"> (stood down)</span>}
      {match && <span className="sr-only"> (matches search)</span>}
    </span>
  );
}
