"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Coords, Incident } from "@/lib/types";
import { cachedGeocode, forwardGeocode } from "@/lib/geocode";
import type { Placed } from "@/lib/map-features";
import { entriesInWindow, pendingLookups, placeEntries } from "@/lib/map-jobs";

// Rows → jobs in the window → jobs with somewhere to go, geocoding as needed.
export function usePlacedJobs(
  incidents: Incident[],
  hours: number,
  now: number,
  token: string | undefined,
) {
  // Lookups that have come back, keyed by the query that was asked. Shared
  // across jobs: a suburb is looked up once however many jobs sit in it.
  const [geo, setGeo] = useState<Map<string, Coords>>(() => new Map());
  const placedRef = useRef<Map<string, Placed>>(new Map());

  const entries = useMemo(() => entriesInWindow(incidents, hours, now), [incidents, hours, now]);

  // Every job that can be put somewhere, with how well we know where. Reads the
  // geocode cache synchronously, so a suburb resolved on an earlier visit is on
  // the map in the first paint rather than a request later.
  const placed = useMemo(
    () => placeEntries(entries, (query) => geo.get(query) ?? cachedGeocode(query)),
    [entries, geo],
  );

  useEffect(() => {
    placedRef.current = new Map(placed.map((p) => [p.entry.key, p]));
  }, [placed]);

  // Look up the places we don't have yet. Four at a time: enough that a busy
  // window fills in quickly, few enough that opening the map fires fifty
  // requests at once.
  //
  // Nothing is remembered here about what has been asked, and no request is
  // cancelled when this re-runs. lib/geocode.ts already returns the same promise
  // to everyone waiting on a query and answers a known miss without a request,
  // so a repeat pass costs nothing — while a component-level "already asked"
  // set would turn one dropped connection into a job that never gets a pin.
  useEffect(() => {
    if (!token) return;
    const pending = pendingLookups(entries, cachedGeocode);
    if (pending.size === 0) return;

    let alive = true;
    (async () => {
      const queue = [...pending.entries()];
      while (queue.length > 0 && alive) {
        const batch = queue.splice(0, 4);
        const found = await Promise.all(
          batch.map(async ([query, types]) => {
            const coords = await forwardGeocode(query, token, { types });
            return [query, coords] as const;
          }),
        );
        if (!alive) return;
        const hits = found.filter((f): f is readonly [string, Coords] => f[1] !== null);
        if (hits.length === 0) continue;
        setGeo((held) => {
          const next = new Map(held);
          for (const [query, coords] of hits) next.set(query, coords);
          return next;
        });
      }
    })();

    return () => { alive = false; };
  }, [entries, token]);

  return { entries, placed, placedRef };
}
