"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Incident } from "@/lib/types";
import { hasIncidentNumber } from "@/lib/parser";
import { jobKey, mergeById } from "@/lib/entries";
import { searchText } from "@/lib/query";
import { fetchJob, fetchSearch, type GetToken } from "./api";
import { filterJobs, indexJobs, rowMatches } from "./job-search";
import { applyEvents, type LiveEvent } from "./live-rows";
import type { BoardData } from "./use-board-data";

const SEARCH_DEBOUNCE_MS = 300;

const holdsJob = (rows: Incident[], inc: Incident) => rows.some((i) => jobKey(i) === jobKey(inc));

/**
 * What the board shows for what is typed in the search box.
 *
 * The typed text filters the loaded jobs immediately, which is what makes the box
 * feel like it's responding to the keystroke. The server's matches for the whole
 * table are folded into the same pool as they arrive, so the list fills in
 * downwards rather than being replaced, and everything in the pool is held to one
 * standard (job-search.ts).
 */
export function useBoardSearch(data: BoardData, getToken: GetToken) {
  const { incidents, liveLog, subscribe, patchLoaded, gaps } = data;
  const [search, setSearch] = useState("");
  // Only separators is not a search: it would match everything.
  const typed = searchText(search) ? search.trim() : "";

  // Whole-table search results, kept apart from `incidents` on purpose: they're
  // history being looked up, not traffic arriving, so they must not reach the
  // flash diff (an hour of matches landing at once would read as an hour of
  // jobs being paged at once) and must not become the paging cursor.
  const [query, setQuery] = useState("");            // debounced copy of `typed`
  const [found, setFound] = useState<Incident[]>([]);
  const [answered, setAnswered] = useState("");      // the query `found` is for
  const [capped, setCapped] = useState(false);
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const foundRef = useRef<Incident[]>([]);

  // Debounce the box, so a search is one request per pause rather than one per
  // keystroke. This only governs when the rest of the table is asked.
  useEffect(() => {
    const t = setTimeout(() => setQuery(typed), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [typed]);

  // Search the whole table. Without this the board's filter could only ever see
  // its loaded rows, so "no results" really meant "not in the newest 200" — and
  // scrolling for more was disabled while searching, so there was no way to find
  // out otherwise.
  useEffect(() => {
    // Mirrored in a ref because live events are handled outside of a render.
    const keep = (rows: Incident[]) => { foundRef.current = rows; setFound(rows); };
    setError(false);
    if (!query) {
      keep([]);
      setAnswered("");
      setCapped(false);
      return;
    }
    let active = true;
    let landed = false;
    const completing = new Set<string>();

    // A live page can make a job match that the search didn't return: usually a
    // brand new one, but possibly an old job re-paged, whose other units are not
    // loaded. The row can't say which, so the job is read once to be sure it is
    // shown whole.
    async function complete(event: LiveEvent) {
      if (event.kind !== "upsert") return;
      const { row } = event;
      if (!hasIncidentNumber(row) || holdsJob(foundRef.current, row) || !rowMatches(row, query)) return;
      const key = jobKey(row);
      if (completing.has(key)) return;
      completing.add(key);
      const since = liveLog.revision;
      const rows = await fetchJob(getToken, key);
      completing.delete(key);
      if (!active || !rows) return;
      keep(mergeById(foundRef.current, applyEvents(rows, liveLog.since(since), (i) => jobKey(i) === key)));
    }

    // Jobs in the results follow live changes wherever they sit in the table. The
    // loaded pages can't do that for them: they leave out rows older than
    // themselves, so a stand-down on a job from Tuesday would never show.
    const unsubscribe = subscribe((event) => {
      keep(applyEvents(foundRef.current, [event], (i) => holdsJob(foundRef.current, i)));
      if (landed) void complete(event);
    });

    const since = liveLog.revision;
    (async () => {
      const result = await fetchSearch(getToken, query);
      if (!active) return;
      landed = true;
      setError(!result);
      setAnswered(query);
      if (!result) return;
      const missed = liveLog.since(since);
      const rows = applyEvents(result.incidents, missed, (i) => holdsJob(result.incidents, i));
      keep(rows);
      setCapped(result.capped);
      patchLoaded(rows);
      for (const event of missed) void complete(event);
    })();
    return () => { active = false; unsubscribe(); };
  // getToken is a fresh closure on every render; keying on the query is what
  // keeps this to one request per search.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, attempt, gaps]);

  // Loaded rows win over search results: both follow live events, but only the
  // loaded ones also get the heartbeat, and results freshen them on arrival.
  const pool = useMemo(
    () => (typed && found.length > 0 ? mergeById(found, incidents) : incidents).filter(hasIncidentNumber),
    [incidents, found, typed],
  );
  const index = useMemo(() => indexJobs(pool), [pool]);
  const jobs = useMemo(() => filterJobs(index, typed), [index, typed]);

  return {
    search,
    setSearch,
    /** What is being searched for, or "" when the box holds nothing to look up. */
    typed,
    /** One entry per job on show, whole. */
    jobs,
    /** Every row behind `jobs`, for handing a job on to its card. */
    pool,
    /** True from the first keystroke, not from when the request leaves. */
    searching: typed !== "" && answered !== typed,
    capped,
    error,
    retry: () => { setAnswered(""); setAttempt((n) => n + 1); },
  };
}
