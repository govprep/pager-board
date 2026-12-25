"use client";

import { useEffect, useMemo, useState } from "react";
import { ageDashboard, sortIncidents } from "@/lib/console/display";
import type { DashboardData } from "@/lib/console/types";
import { authenticatedFetch, onAccessToken } from "@/lib/session-client";

const REFRESH_MS = 60_000;

/** The console's feeds, re-read every minute and aged every second in between. */
export function useDashboard(now: number) {
  const [raw, setRaw] = useState<DashboardData | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    async function load() {
      if (busy || document.visibilityState === "hidden") return;
      busy = true;
      try {
        const res = await authenticatedFetch("/api/console/dashboard", { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(25_000)]) });
        if (!res.ok) throw new Error(String(res.status));
        const next = await res.json() as DashboardData;
        if (controller.signal.aborted) return;
        setRaw(next);
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        busy = false;
      }
    }
    void load();
    const timer = setInterval(() => void load(), REFRESH_MS);
    const onVisible = () => void load();
    document.addEventListener("visibilitychange", onVisible);
    const stopListening = onAccessToken(() => void load());
    return () => {
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      stopListening();
    };
  }, []);

  // A screen that has stopped hearing must say so, not keep yesterday's all-clear.
  const data = useMemo(() => raw && ageDashboard(raw, now, failed), [raw, now, failed]);
  const incidents = useMemo(() => sortIncidents(raw?.rfsIncidents.data ?? []), [raw]);
  return { data, incidents, failed };
}
