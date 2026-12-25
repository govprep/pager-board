"use client";

import { useEffect, useState } from "react";
import type { OpenNotice } from "./open-job";
import { lastUpdated } from "./saved-board";

function useOnline(): boolean {
  const [online, setOnline] = useState(true);
  useEffect(() => {
    const read = () => setOnline(navigator.onLine !== false);
    read();
    window.addEventListener("online", read);
    window.addEventListener("offline", read);
    return () => {
      window.removeEventListener("online", read);
      window.removeEventListener("offline", read);
    };
  }, []);
  return online;
}

/**
 * Failed reads of the board, each with its way out. Jobs still on screen after one
 * are as old as the last read that worked, so that is said with it.
 */
export function FeedErrors({
  feedError,
  updatedAt,
  onRefresh,
  searchError,
  onRetrySearch,
}: {
  feedError: string;
  /** When the board was last read successfully; 0 is never. */
  updatedAt: number;
  onRefresh: () => void;
  searchError: boolean;
  onRetrySearch: () => void;
}) {
  const online = useOnline();
  return (
    <>
      {!online ? (
        <div className="feed-error" role="alert">
          <strong>Offline{updatedAt ? `, last updated ${lastUpdated(updatedAt)}` : ""}</strong>
          New jobs won&apos;t show until you&apos;re connected.
        </div>
      ) : feedError && (
        <div className="feed-error" role="alert">
          {feedError}{updatedAt ? ` Last updated ${lastUpdated(updatedAt)}.` : ""}
          <button className="chip" onClick={onRefresh}>Retry</button>
        </div>
      )}
      {searchError && <div className="feed-error" role="alert">Couldn't search all incidents. <button className="chip" onClick={onRetrySearch}>Retry search</button></div>}
    </>
  );
}

// A search is answered from the whole table, so say where the answer stands:
// still being looked up, complete, or capped. Above the results rather than under
// them — the point of a cap is to be read before you conclude the older job
// you're after doesn't exist. Outside the scrolling list so it stays put while
// you read down the matches.
//
// The cap is on matching rows, so the number of jobs it leaves varies. What is
// true either way, and what this says, is how many jobs are on show and that they
// are the newest.
export function SearchNote({
  search,
  count,
  searching,
  capped,
}: {
  search: string;
  count: number;
  searching: boolean;
  capped: boolean;
}) {
  const incidents = count === 1 ? "incident" : "incidents";
  return (
    <div className="search-note">
      {searching
        ? "Searching every incident…"
        : capped
          ? `Newest ${count} matching ${incidents} shown — narrow the search to reach older ones`
          : `${count} ${incidents} matching “${search}”`}
    </div>
  );
}

/** Why a notification's incident has no card on screen. */
export function OpenJobNotice({
  incidentNo,
  notice,
  onRetry,
  onDismiss,
}: {
  incidentNo: string;
  notice: OpenNotice;
  onRetry: () => void;
  onDismiss: () => void;
}) {
  if (notice === "loading") {
    return <div className="open-notice" role="status">Opening incident {incidentNo}…</div>;
  }
  return (
    <div className="open-notice" role="alert">
      <span>
        {notice === "missing"
          ? `Incident ${incidentNo} is no longer on the board. It may have been removed or corrected.`
          : `Couldn't load incident ${incidentNo}. Check your connection and try again.`}
      </span>
      {notice === "error" && <button className="chip" onClick={onRetry}>Retry</button>}
      <button className="chip" onClick={onDismiss}>Dismiss</button>
    </div>
  );
}
