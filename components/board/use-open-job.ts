"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Incident } from "@/lib/types";
import { jobKey, mergeById } from "@/lib/entries";
import { isIncidentNumber } from "@/lib/query";
import { fetchJob, type GetToken } from "./api";
import { applyEvents } from "./live-rows";
import { cardOf, type OpenJob } from "./open-job";
import type { BoardData } from "./use-board-data";

/**
 * The open incident card, whether it was opened from a row or by a notification.
 *
 * What is remembered is which job, not a picture of it: the card is rebuilt from
 * that job's rows as they change, so a unit added while it is open appears on it.
 * Opening also reads the whole job, which is what lets a notification open one
 * that isn't on the loaded page.
 */
export function useOpenJob(data: BoardData, getToken: GetToken, onDeepLink: () => void) {
  const { incidents, liveLog, subscribe, patchLoaded, refreshes } = data;
  const [open, setOpen] = useState<OpenJob | null>(null);
  const [attempt, setAttempt] = useState(0);
  const no = open?.no;

  /** `rows` is whatever is already held of the job, so the card opens at once. */
  const openJob = useCallback((incidentNo: string, rows: Incident[] = []) => {
    const wanted = incidentNo.trim();
    setOpen((held) => ({
      no: wanted,
      // A second tap on the job already open must not blank its card meanwhile.
      rows: held?.no === wanted ? mergeById(held.rows, rows) : rows,
      phase: isIncidentNumber(wanted) ? "loading" : "missing",
    }));
    // Every request counts, even for the same job: its card may have been closed
    // since the last tap, or the job may have failed to load or been missing.
    setAttempt((n) => n + 1);
  }, []);

  // Notification taps reach us two ways: a fresh tab opened at ?incident=NNN, or
  // a message from the service worker when it focused an already-open board.
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const deepLink = params.get("incident");
    if (deepLink) {
      onDeepLink();
      openJob(deepLink);
      // Drop the param so a manual refresh doesn't keep re-opening the card.
      params.delete("incident");
      const qs = params.toString();
      window.history.replaceState(null, "", window.location.pathname + (qs ? `?${qs}` : ""));
    }

    const onMessage = (e: MessageEvent) => {
      if (e.data?.type === "open-incident" && e.data.incidentNo) {
        onDeepLink();
        openJob(String(e.data.incidentNo));
      }
    };
    navigator.serviceWorker?.addEventListener("message", onMessage);
    return () => navigator.serviceWorker?.removeEventListener("message", onMessage);
  // Registered once; onDeepLink only ever calls a state setter.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => subscribe((event) => {
    setOpen((held) => {
      if (!held) return held;
      const rows = applyEvents(held.rows, [event], (i) => jobKey(i) === held.no);
      return rows === held.rows ? held : { ...held, rows };
    });
  }), [subscribe]);

  // Read the whole job on opening, and again whenever the board itself refreshes,
  // so the card keeps up on the heartbeat when Realtime is down.
  useEffect(() => {
    if (!no || !isIncidentNumber(no)) return;
    let active = true;
    const since = liveLog.revision;
    (async () => {
      const read = await fetchJob(getToken, no);
      if (!active) return;
      const rows = read && applyEvents(read, liveLog.since(since), (i) => jobKey(i) === no);
      if (rows) patchLoaded(rows);
      setOpen((held) => {
        if (held?.no !== no) return held;
        if (!rows) return { ...held, phase: "error" };
        return { ...held, rows, phase: rows.length > 0 ? "ready" : "missing" };
      });
    })();
    return () => { active = false; };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [no, attempt, refreshes]);

  const card = useMemo(
    () => (open ? cardOf(open, incidents) : { entry: null, notice: null }),
    [open, incidents],
  );

  return {
    ...card,
    no: no ?? "",
    openJob,
    close: () => setOpen(null),
    retry: () => { if (no) openJob(no); },
  };
}
