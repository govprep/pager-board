"use client";

import { useEffect, useRef, useState } from "react";
import type { Entry } from "@/lib/entries";
import { arrivedJobs, joinedUnitKeys, toastFor, unitsByJob, type Toast } from "@/lib/map-jobs";
import type { JobCardState } from "./use-job-card";

// How long a new job keeps its pulse ring on the map. Two minutes: long enough
// to still be beaconing when someone looks up at the screen, short enough that a
// busy hour doesn't end up with a dozen markers all pulsing at once.
const PULSE_MS = 120_000;

// How long the banner announcing it stays up. It fades out at the end of it
// rather than vanishing — the CSS animation in globals.css is timed against this.
const TOAST_MS = 20_000;

// How long a resource that has just joined a job flashes on its card: three
// 1.12s blinks, in step with the `unit-added-pulse` animation in globals.css
// that the board's badges use. Same idiom in both places — on this app, that
// blue means "this is new".
const FLASH_MS = 3360;

// What has just changed, and the ways the map says so.
export function useNewJobs(
  entries: Entry[],
  loading: boolean,
  { selectedRef, autoCardRef, openCard }: JobCardState,
  chime: () => void,
) {
  const [toasts, setToasts] = useState<Toast[]>([]);
  // Jobs that arrived while this map has been open, and when. Drives the pulse
  // ring and nothing else — the toast keeps its own list so it can be dismissed.
  const [freshKeys, setFreshKeys] = useState<Map<string, number>>(() => new Map());
  // Resources that have just joined a job already on the map, as {job, resource}
  // keys. Drives the blue blink on the card's badges.
  const [joinedUnits, setJoinedUnits] = useState<Set<string>>(() => new Set());
  // Each job's resources as the last pass saw them — the baseline for both
  // "this job is new" and "this resource just joined it".
  const seenRef = useRef<Map<string, Set<string>> | null>(null);
  const joinTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  // Every job on the map is compared against the pass before. One we've never
  // held, and that was paged in the last ten minutes, is news, and it says so
  // four ways: a banner across the top, its card opening itself in the corner,
  // a ring beaconing on the marker, and (if it's switched on) a chime. The ten
  // minutes is what separates a job being paged from an older one arriving
  // because the window was widened or a slow source caught up.
  useEffect(() => {
    // Not until the first page has landed. The baseline was otherwise taken on
    // the render before it — an empty map — so every recent job on that page
    // announced itself, and a refresh always "found" the last few calls.
    if (loading) return;

    // What each job had last pass, so both kinds of change can be read off one
    // comparison: a job that wasn't there at all, and a resource joining one
    // that was.
    const next = unitsByJob(entries);
    const before = seenRef.current;
    seenRef.current = next;
    if (!before) return; // first loaded pass: the whole window would ring at once

    const joined = joinedUnitKeys(entries, before);
    if (joined.length > 0) {
      setJoinedUnits((held) => new Set([...held, ...joined]));
      for (const key of joined) {
        const timers = joinTimersRef.current;
        clearTimeout(timers.get(key));
        // Dropped on a timer rather than on animationend, so it still clears for
        // someone whose reduced-motion setting has turned the animation off.
        timers.set(key, setTimeout(() => {
          timers.delete(key);
          setJoinedUnits((held) => {
            if (!held.has(key)) return held;
            const rest = new Set(held);
            rest.delete(key);
            return rest;
          });
        }, FLASH_MS));
      }
    }

    const arrived = arrivedJobs(entries, before, Date.now());
    if (arrived.length === 0) return;

    const at = Date.now();
    setFreshKeys((held) => {
      const next = new Map(held);
      for (const e of arrived) next.set(e.key, at);
      return next;
    });
    setToasts((held) =>
      [...arrived.map((e) => toastFor(e, at)), ...held].slice(0, 4),
    );
    chime();

    // ...and the newest of them opens its own card, so the answer to "what was
    // that?" is already on screen. Only over an empty corner or over another
    // card that opened itself — a card somebody actually asked for is theirs
    // until they close it, or until its job leaves the window and takes the card
    // with it. `arrived` follows `entries`, which is newest first.
    const newest = arrived[0];
    const open = selectedRef.current;
    const theirs = open !== null && !autoCardRef.current && entries.some((e) => e.key === open);
    if (newest && !theirs) openCard(newest.key, true);
  }, [entries, loading, openCard, chime, selectedRef, autoCardRef]);

  // Badge timers outlive a refresh but must not outlive the map.
  useEffect(() => {
    const timers = joinTimersRef.current;
    return () => { for (const t of timers.values()) clearTimeout(t); };
  }, []);

  // Retire the pulse and the toasts on their own clocks.
  useEffect(() => {
    if (freshKeys.size === 0 && toasts.length === 0) return;
    const t = setInterval(() => {
      const at = Date.now();
      setFreshKeys((held) => {
        const next = new Map([...held].filter(([, when]) => at - when < PULSE_MS));
        return next.size === held.size ? held : next;
      });
      setToasts((held) => {
        const next = held.filter((toast) => at - toast.at < TOAST_MS);
        return next.length === held.length ? held : next;
      });
    }, 1_000);
    return () => clearInterval(t);
  }, [freshKeys, toasts]);

  return { toasts, freshKeys, joinedUnits };
}
