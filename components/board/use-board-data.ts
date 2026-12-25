"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Incident } from "@/lib/types";
import { getBrowserClient } from "@/lib/supabase-browser";
import { toIncident } from "@/lib/incident-row";
import { isBlockedIncident } from "@/lib/blocked-incidents";
import { mergeById } from "@/lib/entries";
import { onAccessToken } from "@/lib/session-client";
import type { LiveState } from "@/components/LiveDot";
import { PAGE_SIZE, fetchPage, type GetToken } from "./api";
import { LiveLog, foldLive, foldPage, patchKnown, type LiveEvent } from "./live-rows";
import { saveBoard } from "./saved-board";

// How long to wait before re-reading the board after a change that can't be
// applied from its own payload. Long enough that a wipe — one event per deleted
// row — costs a single fetch instead of hundreds.
const REFRESH_DEBOUNCE_MS = 250;

/**
 * The loaded pages, kept live: the first load, older pages on demand, Realtime,
 * and the heartbeat that covers for Realtime when it drops.
 *
 * Search results and the open card keep rows of their own; they follow the same
 * live events through `subscribe` and `liveLog`.
 */
export function useBoardData(getToken: GetToken) {
  const [incidents, setIncidents] = useState<Incident[]>([]);
  // False only until the first page lands — an empty board and a board that
  // hasn't answered yet are different things, and "No incidents." is a lie about
  // the second one.
  const [loading, setLoading] = useState(true);
  const [feedError, setFeedError] = useState("");
  const [pageError, setPageError] = useState(false);
  // When the server was last read successfully; 0 is never. What the board says
  // its age is, whenever it can't be sure of being current.
  const [updatedAt, setUpdatedAt] = useState(0);
  const refreshSequence = useRef(0);
  const refreshFailed = useRef(false);
  // The newest row of the last page folded in, or null before the first. See foldPage.
  const topRef = useRef<Incident | null>(null);
  // Counts the times paging started again from the newest page.
  const paging = useRef(0);
  // Whether the Realtime socket is joined. When it isn't, the board is running on
  // the 30s heartbeat below, and the topbar says so rather than leaving a stalled
  // board looking like a quiet one.
  const [live, setLive] = useState<LiveState>("connecting");
  // Infinite scroll: whether older rows remain to load, and a guard against
  // firing overlapping "load older" fetches. `incidentsRef` mirrors the state
  // so the observer callback always reads the current oldest-row cursor.
  const [hasMore, setHasMore] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const incidentsRef = useRef<Incident[]>([]);
  const loadingRef = useRef(false);
  // Mirrored for the Realtime handler, which is registered once on mount and so
  // would otherwise close over the first render's `hasMore`.
  const hasMoreRef = useRef(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Set for the one board change that is never news: the older page a scroll
  // just pulled in. See the diff effect in use-flash.ts.
  const pagedInRef = useRef(false);

  const [liveLog] = useState(() => new LiveLog());
  const listeners = useRef(new Set<(event: LiveEvent) => void>());
  // Counts the board's own successful reads, for an open card to re-read with.
  const [refreshes, setRefreshes] = useState(0);
  // Counts the times live events may have been missed: the socket came back, or
  // the app did. Results that only live events keep current are asked for again.
  const [gaps, setGaps] = useState(0);

  useEffect(() => { incidentsRef.current = incidents; }, [incidents]);
  const moreRemain = (more: boolean) => { hasMoreRef.current = more; setHasMore(more); };

  // Keep a copy for opening without a connection. On each good read, not on each
  // change: the age it is shown with has to be one the server vouched for.
  useEffect(() => {
    if (updatedAt) saveBoard(incidents, updatedAt);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [updatedAt]);

  const subscribe = useCallback((listener: (event: LiveEvent) => void) => {
    listeners.current.add(listener);
    return () => { listeners.current.delete(listener); };
  }, []);

  /** Freshen loaded rows from another read, without adding any. */
  const patchLoaded = useCallback((fresh: Incident[]) => {
    setIncidents((prev) => patchKnown(prev, fresh));
  }, []);

  // Pull the newest page. Used for the first load and every Realtime/poll
  // refresh. A short page means it's the whole table; a full page means more rows
  // exist below, so it is folded into the older pages we've already loaded.
  async function refresh() {
    const sequence = ++refreshSequence.current;
    const revision = liveLog.revision;
    const page = await fetchPage(getToken);
    if (sequence !== refreshSequence.current) return;
    setLoading(false);
    refreshFailed.current = !page;
    if (!page) { setFeedError("Couldn't refresh incidents. Check your connection and try again."); return; }
    setFeedError("");
    setRefreshes((n) => n + 1);
    setUpdatedAt(Date.now());
    const whole = page.length < PAGE_SIZE;
    const top = topRef.current;
    const { reset } = foldPage([], page, { whole, top });
    const more = reset ? !whole : hasMoreRef.current;
    topRef.current = page[0] ?? null;
    if (reset) {
      paging.current += 1;
      setPageError(false);
    }
    moreRemain(more);
    // Anything that arrived live since asking is newer than the answer.
    const missed = liveLog.since(revision);
    setIncidents((prev) => foldLive(foldPage(prev, page, { whole, top }).rows, missed, more));
  }

  // Fold one change straight into the board. A Realtime payload carries the whole
  // row, so an arriving page needs no round trip at all — the fetch it used to
  // trigger cost a request per event, and a job paged to six brigades is six
  // events inside a couple of seconds.
  function applyLive(event: LiveEvent) {
    liveLog.record(event);
    const more = hasMoreRef.current;
    setIncidents((prev) => foldLive(prev, [event], more));
    for (const listener of listeners.current) listener(event);
  }

  // A DELETE payload carries only the primary key: enough to drop that row, but
  // a wipe still needs the board re-read — coalesced, since a wipe arrives as one
  // event per row.
  function scheduleRefresh() {
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      refresh();
    }, REFRESH_DEBOUNCE_MS);
  }

  // Append the next older page. Fired by the scroll sentinel in BoardTable.tsx.
  async function loadMore() {
    if (loadingRef.current || !hasMore) return;
    const started = paging.current;
    const revision = liveLog.revision;
    const oldest = incidentsRef.current[incidentsRef.current.length - 1];
    if (!oldest) return;
    loadingRef.current = true;
    setLoadingMore(true);
    const page = await fetchPage(getToken, oldest);
    // The list it was to go under has been replaced.
    if (started !== paging.current) {
      loadingRef.current = false;
      setLoadingMore(false);
      return;
    }
    setPageError(!page);
    if (page) {
      // Older pages are history reaching the board, not traffic arriving on it —
      // told to the flash diff here rather than guessed at there, since a page
      // this far back can still change what a loaded job says (see the effect).
      pagedInRef.current = true;
      const more = page.length === PAGE_SIZE;
      const missed = liveLog.since(revision);
      moreRemain(more);
      setIncidents((prev) => foldLive(mergeById(page, prev), missed, more));
    }
    loadingRef.current = false;
    setLoadingMore(false);
  }

  useEffect(() => {
    // Load the board now (no server prefetch — the gate renders us empty).
    refresh();

    // Supabase Realtime — instant push on any INSERT/UPDATE/DELETE. The row
    // rides along with the event, so INSERT/UPDATE go straight onto the board;
    // only a DELETE (primary key only) has to ask the server anything.
    const channel = getBrowserClient()
      .channel("incidents-live")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "incidents" },
        (payload) => {
          const row = payload.eventType === "DELETE" ? null : payload.new;
          if (row && typeof row.id === "string") {
            const incident = toIncident(row);
            if (!isBlockedIncident(incident.incidentNo)) applyLive({ kind: "upsert", row: incident });
          } else {
            const { id } = (payload.old ?? {}) as { id?: unknown };
            applyLive({ kind: "delete", id: typeof id === "string" ? id : "" });
            scheduleRefresh();
          }
        },
      )
      .subscribe();

    // The live readout is *read* from the channel rather than pushed to us by its
    // subscribe callback. Strict Mode mounts this effect twice, so the callback
    // belonging to the channel we just removed could land after the replacement's
    // — and since a joined channel never reports again, that pinned the readout to
    // "reconnecting" on a board that was being pushed to perfectly well. Polling a
    // property can't be raced by anything, and it self-heals within one tick
    // whatever the socket does.
    let dropped = false;
    const readState = () => {
      const s = channel.state;
      setLive(s === "joined" ? "live" : s === "joining" ? "connecting" : "down");
      if (s !== "joined") dropped = true;
      else if (dropped) { dropped = false; setGaps((n) => n + 1); }
    };
    const liveTimer = setInterval(readState, 2_000);

    // Fallback heartbeat poll every 30s in case the Realtime socket drops.
    const t = setInterval(refresh, 30_000);

    // A backgrounded PWA freezes its timers and drops the Realtime socket, so it
    // shows stale data the moment it's reopened. Pull fresh on every return to
    // the foreground (and re-subscribe so live updates resume).
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      refresh();
      if (channel.state !== "joined") channel.subscribe();
      readState();
    };
    // Separate from the above, which also runs whenever a desktop window is
    // clicked back into: re-running a whole-table search for that would be waste.
    const onReturn = () => { if (document.visibilityState === "visible") setGaps((n) => n + 1); };
    document.addEventListener("visibilitychange", onVisible);
    document.addEventListener("visibilitychange", onReturn);
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onVisible);
    window.addEventListener("pageshow", onVisible);
    // A read that gave up waiting for a session needn't wait for the heartbeat too.
    const offToken = onAccessToken(() => { if (refreshFailed.current) void refresh(); });

    return () => {
      offToken();
      refreshSequence.current += 1;
      getBrowserClient().removeChannel(channel);
      clearInterval(t);
      clearInterval(liveTimer);
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      // Cleared as well as cancelled, or a remount would think one was pending.
      refreshTimerRef.current = null;
      document.removeEventListener("visibilitychange", onVisible);
      document.removeEventListener("visibilitychange", onReturn);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onVisible);
      window.removeEventListener("pageshow", onVisible);
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return {
    incidents, loading, feedError, updatedAt, live, refresh,
    hasMore, loadingMore, pageError, loadMore,
    pagedInRef, subscribe, liveLog, patchLoaded, refreshes, gaps,
  };
}

export type BoardData = ReturnType<typeof useBoardData>;
