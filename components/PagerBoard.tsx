"use client";

import { useMemo } from "react";
import { lgaFromLocation, lgaKey } from "@/lib/lga";
import { jobKey } from "@/lib/entries";
import { useSessionInfo } from "@/lib/session-client";
import BoardSkeleton from "@/components/board/BoardSkeleton";
import BoardTable from "@/components/board/BoardTable";
import { FeedErrors, OpenJobNotice, SearchNote } from "@/components/board/BoardNotices";
import IncidentModal from "@/components/board/IncidentModal";
import Topbar from "@/components/board/Topbar";
import { useBoardData } from "@/components/board/use-board-data";
import { useBoardSearch } from "@/components/board/use-board-search";
import { useFlash } from "@/components/board/use-flash";
import { useOpenJob } from "@/components/board/use-open-job";
import "@/components/board/board.css";

export default function PagerBoard({
  getToken,
  onSignOut,
}: {
  getToken: () => string | null;
  onSignOut: () => void;
}) {
  const data = useBoardData(getToken);
  const { incidents, loading, feedError } = data;
  const { search, setSearch, typed, jobs, pool, searching, capped, error, retry } = useBoardSearch(data, getToken);
  const card = useOpenJob(data, getToken, () => setSearch(""));
  const { isAdmin } = useSessionInfo();
  const flashing = useFlash(incidents, loading, data.pagedInRef);

  // Areas offered by the alert-preferences picker: every LGA the loaded
  // incidents mention, commonest first. Built from the board's own rows (not
  // the search's, so searching doesn't change the list) which guarantees the
  // names are spelled exactly as they arrive over the air. Counted per incident
  // rather than per page, so a job paged to six brigades doesn't read as six jobs.
  const lgaOptions = useMemo(() => {
    const counts = new Map<string, { name: string; seen: Set<string> }>();
    for (const i of incidents) {
      const name = lgaFromLocation(i.location);
      if (!name) continue;
      const key = lgaKey(name);
      if (!counts.has(key)) counts.set(key, { name, seen: new Set() });
      counts.get(key)!.seen.add(jobKey(i));
    }
    return [...counts.values()]
      .map(({ name, seen }) => ({ name, count: seen.size }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [incidents]);

  return (
    <div className="app">
      <Topbar search={search} onSearch={setSearch} lgaOptions={lgaOptions} live={data.live} onSignOut={onSignOut} isAdmin={isAdmin} />

      <FeedErrors
        feedError={feedError}
        onRefresh={() => void data.refresh()}
        searchError={error && typed !== ""}
        onRetrySearch={retry}
      />
      {card.notice && (
        <OpenJobNotice incidentNo={card.no} notice={card.notice} onRetry={card.retry} onDismiss={card.close} />
      )}
      {typed && jobs.length > 0 && !error && (
        <SearchNote search={typed} count={jobs.length} searching={searching} capped={capped} />
      )}

      <div className="list-wrap">
        <BoardTable
          jobs={jobs}
          search={typed}
          flashing={flashing}
          onOpen={({ key }) => card.openJob(key, pool.filter((i) => jobKey(i) === key))}
          canLoadMore={data.hasMore && !typed}
          loadingMore={data.loadingMore}
          pageError={data.pageError}
          onLoadMore={() => void data.loadMore()}
        />

        {loading && jobs.length === 0 ? (
          <BoardSkeleton />
        ) : jobs.length === 0 && !feedError && !error ? (
          <div className="empty">
            {searching
              ? "Searching every incident…"
              : typed
                ? `No results for "${typed}"`
                : "No incidents."}
          </div>
        ) : null}
      </div>

      {card.entry && (
        // Keyed by job, not by row: the row its details come from changes as
        // fuller pages arrive, and that must not rebuild a card someone is reading.
        <IncidentModal
          key={card.entry.key}
          entry={card.entry}
          search={typed}
          getToken={getToken}
          onClose={card.close}
        />
      )}
    </div>
  );
}
