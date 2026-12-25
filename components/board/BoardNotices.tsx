import type { OpenNotice } from "./open-job";

/** Failed reads of the board, each with its way out. */
export function FeedErrors({
  feedError,
  onRefresh,
  searchError,
  onRetrySearch,
}: {
  feedError: string;
  onRefresh: () => void;
  searchError: boolean;
  onRetrySearch: () => void;
}) {
  return (
    <>
      {feedError && <div className="feed-error" role="alert">{feedError} <button className="chip" onClick={onRefresh}>Retry</button></div>}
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
