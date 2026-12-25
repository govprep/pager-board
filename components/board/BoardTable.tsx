"use client";

import { Fragment, useEffect, useMemo, useRef } from "react";
import type { Entry } from "@/lib/entries";
import { dateKey } from "@/lib/time";
import BoardRow from "./BoardRow";
import type { FlashKind } from "./use-flash";

export default function BoardTable({
  jobs,
  search,
  flashing,
  onOpen,
  canLoadMore,
  loadingMore,
  pageError,
  onLoadMore,
}: {
  jobs: Entry[];
  search: string;
  flashing: ReadonlyMap<string, FlashKind>;
  onOpen: (entry: Entry) => void;
  /** Older pages remain, and scrolling should fetch them. */
  canLoadMore: boolean;
  loadingMore: boolean;
  pageError: boolean;
  onLoadMore: () => void;
}) {
  const sentinelRef = useRef<HTMLTableRowElement | null>(null);

  const grouped = useMemo(() => {
    const map = new Map<string, Entry[]>();
    for (const m of jobs) {
      const d = dateKey(m.inc.receivedAt);
      if (!map.has(d)) map.set(d, []);
      map.get(d)!.push(m);
    }
    return [...map.entries()].sort((a, b) => b[0].localeCompare(a[0]));
  }, [jobs]);

  // Load older rows as the sentinel row nears the viewport. `rootMargin` starts
  // the fetch ~600px early so scrolling stays smooth. Re-runs when `canLoadMore`
  // flips (mounting/unmounting the sentinel) so the observer tracks it.
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || !canLoadMore || pageError) return;
    const obs = new IntersectionObserver(
      (entries) => { if (entries[0].isIntersecting) onLoadMore(); },
      { rootMargin: "600px" },
    );
    obs.observe(el);
    return () => obs.disconnect();
  // Re-observe when a load finishes so a still-visible sentinel keeps paging.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canLoadMore, loadingMore, pageError]);

  return (
    <>
      {/* Widths are authoritative here (table-layout: fixed in globals.css),
          so a long incident type can't quietly widen its column at the
          address's expense. Sized from the real traffic: incident numbers run
          to 9 characters, and 4 units covers 90% of jobs.

          Address is deliberately last, and is the one column left to take
          whatever is over. Most of the traffic is FRNSW, whose pages carry no
          address at all — the whole line is
          "FRINC TYPE: AFA TURNOUT: 66 INC: 156572" — so when Address sat in
          the middle at full flex it left a void across most of the board
          while the columns that always have something to say were squeezed
          against the right edge, wrapping the resources onto three lines.
          Sitting last, the space it can't use is simply the end of the row.

          Call Sign is a percentage rather than a fixed width so it keeps its
          share on a laptop instead of collapsing back to a wrapping column;
          ~32% fits six badges, which covers all but the largest turnouts. */}
      <table className="board-table">
        <thead>
          <tr>
            <th style={{ width: 92 }}>Incident</th>
            <th style={{ width: 66 }}>Time</th>
            <th style={{ width: 200 }}>Type</th>
            {/* Wide enough for the badge it holds, which is the thing this
                column is. "100 / 100" is 9 monospace characters, and the
                badge adds its own padding and border around them — at 64 the
                cell had 36px of content box for ~83px of badge, so every FBI
                on the board hung out over the Call Sign column instead of
                sitting under its own heading. Its cells take the tighter
                8px side padding in globals.css to spend less of the width on
                air. */}
            <th style={{ width: 104 }}>FBI</th>
            <th style={{ width: "32%" }}>Call Sign</th>
            <th>Address</th>
          </tr>
        </thead>
        <tbody>
          {grouped.map(([date, rows]) => (
            <Fragment key={date}>
              <tr className="date-row">
                <td colSpan={6}>{date}</td>
              </tr>
              {rows.map((entry) => (
                <BoardRow key={entry.key} entry={entry} search={search} flashing={flashing} onOpen={onOpen} />
              ))}
            </Fragment>
          ))}
          {canLoadMore && (
            <tr ref={sentinelRef} className="load-sentinel">
              <td colSpan={6}>{pageError ? <button className="chip" onClick={onLoadMore}>Couldn't load earlier incidents. Retry</button> : loadingMore ? "Loading earlier incidents…" : ""}</td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}
