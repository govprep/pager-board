"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Incident } from "@/lib/types";
import { getBrowserClient } from "@/lib/supabase-browser";
import { toIncident } from "@/lib/incident-row";
import { isBlockedIncident } from "@/lib/blocked-incidents";
import { mergeById } from "@/lib/entries";
import { authenticatedFetch, onAccessToken } from "@/lib/session-client";
import { demoIncidents } from "@/lib/map-demo";
import { dropOldRows } from "@/lib/map-jobs";
import type { LiveState } from "@/components/LiveDot";
import { LiveLog, applyEvents, foldPage, type LiveEvent } from "@/components/board/live-rows";
import { DEFAULT_WINDOW } from "./use-map-settings";

const PAGE_SIZE = 200;

// A ceiling on how far back one window change will page. 24 hours of a busy day
// is a few hundred jobs; this is the guard against a runaway loop, not a budget.
const MAX_PAGES = 8;

// How often the clock-driven parts re-read (ages, the window's own cutoff, the
// heat weights). Coarse on purpose — nothing here is displayed to the second.
const TICK_MS = 30_000;

// The rows behind the map: paged in for the window, then kept current by
// Realtime with a heartbeat behind it. Also owns `now`, the map's coarse clock.
export function useIncidentFeed(hours: number, demo: boolean) {
  const [incidents, setIncidents] = useState<Incident[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [live, setLive] = useState<LiveState>("connecting");
  const [loading, setLoading] = useState(true);
  // Whether a read has ever succeeded — unlike `loading`, not satisfied by failing.
  const [loaded, setLoaded] = useState(false);
  const [feedError, setFeedError] = useState("");
  const loadSequence = useRef(0);
  const loadFailed = useRef(false);
  const [liveLog] = useState(() => new LiveLog());
  // The window is read inside a subscription that must only ever be built once,
  // so it's reached through a ref rather than through a dependency list.
  const hoursRef = useRef(DEFAULT_WINDOW);

  useEffect(() => { hoursRef.current = hours; }, [hours]);

  const fetchPage = useCallback(async (before?: Incident): Promise<Incident[] | null> => {
    if (demo) return before ? [] : demoIncidents();
    try {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE) });
      if (before) {
        params.set("before", before.receivedAt);
        params.set("beforeId", before.id);
      }
      const res = await authenticatedFetch(`/api/incidents?${params}`);
      if (!res.ok) return null;
      const data = await res.json();
      return Array.isArray(data.incidents) ? data.incidents : null;
    } catch {
      return null;
    }
  }, [demo]);

  // Pull enough pages to cover the window, newest first, stopping as soon as a
  // page reaches past the cutoff. A quiet four hours is one request; picking 24
  // hours on a busy day is a handful.
  const load = useCallback(async (windowHours: number) => {
    const sequence = ++loadSequence.current;
    const revision = liveLog.revision;
    const cutoff = Date.now() - windowHours * 3_600_000;
    let all: Incident[] = [];
    let before: Incident | undefined;
    let whole = false;

    for (let page = 0; page < MAX_PAGES; page++) {
      const rows = await fetchPage(before);
      if (sequence !== loadSequence.current) return;
      loadFailed.current = !rows;
      if (!rows) {
        if (all.length === 0) {
          setLoading(false);
          setFeedError("Couldn't load incidents. Check your connection and try again.");
          return;
        }
        break;
      }
      all = mergeById(all, rows);
      whole = rows.length < PAGE_SIZE;
      const oldest = all[all.length - 1];
      if (rows.length < PAGE_SIZE || !oldest || new Date(oldest.receivedAt).getTime() < cutoff) break;
      before = oldest;
    }

    if (sequence !== loadSequence.current) return;
    setFeedError("");
    setLoading(false);
    setLoaded(true);
    // Every load reads its whole window, so there is never a gap to leave between
    // it and older held rows: they were read with a wider one, and are kept for
    // going back to it. Realtime changes since asking are newer than the answer.
    const missed = liveLog.since(revision);
    setIncidents((prev) => dropOldRows(
      applyEvents(foldPage(prev, all, { whole, top: all[0] ?? null }).rows, missed, () => true), Date.now()));
  }, [fetchPage, liveLog]);

  useEffect(() => { void load(hours); }, [hours, load]);

  // Live rows, the heartbeat behind them, and a fresh read on every return to
  // the foreground — the same trio the board runs on (components/PagerBoard.tsx),
  // for the same reasons.
  useEffect(() => {
    if (demo) {
      const tick = setInterval(() => setNow(Date.now()), TICK_MS);
      return () => clearInterval(tick);
    }
    const applyLive = (event: LiveEvent) => {
      liveLog.record(event);
      setIncidents((prev) => applyEvents(prev, [event], () => true));
    };
    const channel = getBrowserClient()
      .channel("incidents-map")
      .on(
        "postgres_changes",
        { event: "*", schema: "public", table: "incidents" },
        (payload) => {
          const row = payload.eventType === "DELETE" ? null : payload.new;
          if (row && typeof row.id === "string") {
            const incident = toIncident(row);
            if (!isBlockedIncident(incident.incidentNo)) applyLive({ kind: "upsert", row: incident });
          } else {
            // A DELETE payload carries only the key. That's enough to drop the
            // row, which has to happen here for one older than the read below.
            const gone = payload.eventType === "DELETE" ? payload.old.id : null;
            if (typeof gone === "string") applyLive({ kind: "delete", id: gone });
            void load(hoursRef.current);
          }
        },
      )
      .subscribe();

    const readState = () => {
      const s = channel.state;
      setLive(s === "joined" ? "live" : s === "joining" ? "connecting" : "down");
    };
    const stateTimer = setInterval(readState, 2_000);
    // A hidden map with a live socket still hears every page (and chimes), so
    // the heartbeat is only needed there once the socket has dropped. Coming
    // back to the foreground re-reads either way.
    const heartbeat = setInterval(() => {
      if (document.visibilityState === "hidden" && channel.state === "joined") return;
      void load(hoursRef.current);
    }, 30_000);
    const tick = setInterval(() => setNow(Date.now()), TICK_MS);

    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      setNow(Date.now());
      void load(hoursRef.current);
      if (channel.state !== "joined") channel.subscribe();
      readState();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("pageshow", onVisible);
    // A read that gave up waiting for a session needn't wait for the heartbeat too.
    const offToken = onAccessToken(() => { if (loadFailed.current) void load(hoursRef.current); });

    return () => {
      offToken();
      getBrowserClient().removeChannel(channel);
      clearInterval(stateTimer);
      clearInterval(heartbeat);
      clearInterval(tick);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("pageshow", onVisible);
    };
  }, [demo, load, liveLog]);

  return { incidents, now, live, loading, loaded, feedError, load };
}
