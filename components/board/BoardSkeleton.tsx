// Shown while the first page is in flight. The board can't be prefetched on the
// server (the access gate renders it empty), so without this the first thing a
// cold load says is "No incidents." — which on a board people check to find out
// whether anything is happening is the one wrong answer.
//
// Deliberately not table rows: at phone widths the table is restyled into cards
// by cell position, and placeholder cells would have to play along with a grid
// they aren't part of.
export default function BoardSkeleton() {
  return (
    <div className="skeleton" aria-hidden="true">
      {Array.from({ length: 8 }, (_, n) => (
        <div className="skeleton-row" key={n}>
          <span className="skeleton-bar w-inc" />
          <span className="skeleton-bar w-time" />
          <span className="skeleton-bar w-type" />
          <span className="skeleton-bar w-units" />
          <span className="skeleton-bar w-addr" />
        </div>
      ))}
    </div>
  );
}
