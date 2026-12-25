"use client";

import { useMemo, useRef } from "react";
import { lgaFromLocation, lgaKey } from "@/lib/lga";
import { jobKey, mergeEntries } from "@/lib/entries";
import { useSessionInfo } from "@/lib/session-client";
import BoardSkeleton from "@/components/board/BoardSkeleton";
import BoardTable from "@/components/board/BoardTable";
import { FeedErrors, OpenJobNotice, SearchNote } from "@/components/board/BoardNotices";
import IncidentModal from "@/components/board/IncidentModal";
import Topbar from "@/components/board/Topbar";
import ViewBar, { AreasNotice } from "@/components/board/ViewBar";
import { emptyReason, filterNames, hasAreas, hiddenNote, rowsByJob, selectJobs } from "@/components/board/board-view";
import { lastUpdated } from "@/components/board/saved-board";
import { useArrivalMessage } from "@/components/board/use-arrival-message";
import { useBoardData } from "@/components/board/use-board-data";
import { useBoardSearch } from "@/components/board/use-board-search";
import { useBoardView } from "@/components/board/use-board-view";
import { useFlash } from "@/components/board/use-flash";
import { useMyAreas } from "@/components/board/use-my-areas";
import { useOpenJob } from "@/components/board/use-open-job";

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
  const alertsRef = useRef<HTMLDivElement>(null);
  const { view, chooseView, filters, setFilters } = useBoardView();
  const areas = useMyAreas(view === "mine", alertsRef);

  // Null shows every area, which is also what "My areas" does until we know some.
  const areaPrefs = view === "mine" && hasAreas(areas.prefs) ? areas.prefs : null;
  const rows = useMemo(() => rowsByJob(pool), [pool]);
  const selection = useMemo(() => selectJobs(jobs, rows, areaPrefs, filters), [jobs, rows, areaPrefs, filters]);
  const { shown } = selection;
  const narrowed = areaPrefs !== null || filterNames(filters).length > 0;
  // How far back the loaded jobs reach, for saying what "no jobs" covers.
  const oldest = data.hasMore ? incidents[incidents.length - 1] : undefined;

  const arrival = useArrivalMessage(flashing, (key) => mergeEntries(rows.get(key) ?? [])[0]);

  /** Areas live in the alert settings, so open those: whatever the bell does now. */
  function chooseAreas(): boolean {
    const bell = alertsRef.current?.querySelector<HTMLButtonElement>(":scope > button");
    bell?.click();
    return !!bell;
  }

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
      <Topbar search={search} onSearch={setSearch} lgaOptions={lgaOptions} live={data.live} onSignOut={onSignOut} isAdmin={isAdmin} alertsRef={alertsRef} />

      <main className="board-main">
        <h1 className="sr-only">Incident board</h1>
        <p className="sr-only" role="status" aria-live="polite">{arrival}</p>

        <FeedErrors
          feedError={feedError}
          updatedAt={data.updatedAt}
          onRefresh={() => void data.refresh()}
          searchError={error && typed !== ""}
          onRetrySearch={retry}
        />
        {card.notice && (
          <OpenJobNotice incidentNo={card.no} notice={card.notice} onRetry={card.retry} onDismiss={card.close} />
        )}
        <ViewBar view={view} onView={chooseView} filters={filters} onFilters={setFilters}
          hidden={hiddenNote(selection, typed !== "", Date.now())} />
        {view === "mine" && !areaPrefs && <AreasNotice areas={areas} onChoose={chooseAreas} />}
        {typed && shown.length > 0 && !error && (
          <SearchNote search={typed} count={shown.length} searching={searching} capped={capped} />
        )}

        <div className="list-wrap">
          {loading && jobs.length === 0 ? (
            <BoardSkeleton />
          ) : shown.length === 0 && !feedError && !error ? (
            <div className="empty">
              {searching && jobs.length === 0
                ? "Searching every incident…"
                : emptyReason({
                  search: typed, areas: areaPrefs !== null, filters, selection,
                  since: oldest ? lastUpdated(Date.parse(oldest.receivedAt)) : "",
                })}
            </div>
          ) : null}

          <BoardTable
            jobs={shown}
            search={typed}
            flashing={flashing}
            onOpen={({ key }) => card.openJob(key, pool.filter((i) => jobKey(i) === key))}
            canLoadMore={data.hasMore && !typed}
            autoLoad={!narrowed}
            loadingMore={data.loadingMore}
            pageError={data.pageError}
            onLoadMore={() => void data.loadMore()}
          />
        </div>
      </main>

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
