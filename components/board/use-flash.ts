"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import type { Incident } from "@/lib/types";
import { mergeEntries } from "@/lib/entries";

// How long a flash stays on: three 1s blinks. Kept in step with the
// `unit-added-pulse` / `row-new-pulse` animations in app/styles/board.css — the class is
// dropped on a timer rather than on animationend so it still clears for someone
// whose reduced-motion setting has turned the animation down.
const FLASH_MS = 3000;

// A job has to have been paged this recently to flash as a new arrival. Rows
// appear on the board for two quite different reasons: one was just paged, and
// one is an older page that scrolling has reached (or a feed re-upserting
// history). Only the first is news, and the only thing separating them is the
// clock. Generous enough to cover a slow source — Telegram relays can run
// minutes behind the air — without ever lighting up a backfill.
const NEW_ROW_MAX_AGE_MS = 10 * 60_000;

// One flash map holds every kind of mark: a whole job that has just arrived or
// just changed (keyed by the incident key alone) and a resource added to a job
// already on the board (keyed by both). An incident key never contains a space —
// it's the incident number, or a row id built from one — so the two can't collide
// even though unit names have spaces of their own ("428 QUEANBEYAN"). The value
// says which flash it is.
export function flashKey(incidentKey: string, unit: string): string {
  return `${incidentKey} ${unit}`;
}

// Named for the class each one puts on the element (see board.css):
//   "arrived" — a job paged just now, flashing as a whole row.
//   "changed" — a job already on the board whose details have moved under it: a
//     re-type, a fuller or corrected address, a resource added or stood down.
//   "added"   — the resource that joined, flashing counter to its row.
export type FlashKind = "arrived" | "changed" | "added";

// One job as the last diff pass saw it — everything the board draws that can
// change under it, plus when the job started (which decides whether a job we've
// never held is news or history scrolling into view).
type Seen = {
  units: Set<string>;
  stopped: Set<string>;
  type: string;
  location: string;
  startedAt: string;
};

/**
 * What is flashing on the board right now. `pagedInRef` is raised by the data
 * hook when the change about to arrive is an older page a scroll pulled in: the
 * one board change that is never news.
 */
export function useFlash(
  incidents: Incident[],
  loading: boolean,
  pagedInRef: RefObject<boolean>,
): ReadonlyMap<string, FlashKind> {
  // What's currently flashing and how, and the timers that will clear it.
  // `seenRef` is the previous pass's picture of the board — which jobs were on
  // it, what each said, which resources each had and which of those were stood
  // down — for the effect below to diff against. Null until the first load has
  // been recorded.
  const [flashing, setFlashing] = useState<Map<string, FlashKind>>(() => new Map());
  const seenRef = useRef<Map<string, Seen> | null>(null);
  const flashTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());

  // ── flash what has just changed ──────────────────────────────────────────
  //
  // A live board changes under the person reading it, and every change says so in
  // the same idiom: three hard blue blinks on the same beat, blue because red on
  // this board means stood down.
  //
  // The row is what flashes, for a job just paged and for a job that has changed
  // alike — a re-type, an address that has come through fuller or been corrected,
  // a resource added, a resource stood down. It's the row that's different, and it
  // sits in a list nobody may be looking at.
  //
  // A resource that has just been added flashes too, but *counter* to its row:
  // it lights first, then switches with the row (see board.css). A
  // badge blinking in step with its row would just be part of the wash, and on a
  // job already running six appliances the whole question is which one joined.
  //
  // Diffed against the loaded `incidents` rather than what is on screen, so typing
  // in the search box — which folds whole-table matches into the view — can't read
  // as jobs and resources arriving. Through mergeEntries, so what's compared is what's drawn:
  // the type and address on screen are reconciled across a job's rows, and
  // diffing the rows themselves would miss a re-type that arrives on a page the
  // board doesn't show.
  //
  // Two things that are not news are held back. A job we've never held has to be
  // *recent* to flash, because reaching an older page by scrolling also produces
  // keys we've never held. And a scroll-load is skipped outright: pulling in a
  // job's older sibling rows can hand the reconciliation above a fuller address
  // for a job already on the board, which is a page from an hour ago arriving,
  // not the job changing.
  //
  // A layout effect so the mark is on a new row before it is first painted:
  // use-drop-in.ts has to lift it above the list before anyone sees it.
  useLayoutEffect(() => {
    // Nothing has arrived yet, so there is no picture to remember. Without this
    // the baseline is taken on the render *before* the first page lands — an
    // empty board — and every job on that page then reads as one that has just
    // been paged. Refreshing the board flashed the last few jobs every time.
    if (loading) return;

    const next = new Map<string, Seen>();
    for (const { key, inc, units } of mergeEntries(incidents)) {
      next.set(key, {
        units: new Set(units.map((u) => u.name)),
        stopped: new Set(units.filter((u) => u.stopped).map((u) => u.name)),
        type: inc.type,
        location: inc.location,
        startedAt: inc.receivedAt,
      });
    }

    const prev = seenRef.current;
    seenRef.current = next;
    const backfilled = pagedInRef.current;
    pagedInRef.current = false;
    if (!prev) return;      // first load — the whole board would be "new"
    if (backfilled) return; // history, now recorded, but nothing to announce

    const cutoff = Date.now() - NEW_ROW_MAX_AGE_MS;
    const marks = new Map<string, FlashKind>();
    for (const [key, now] of next) {
      const before = prev.get(key);
      if (!before) {
        if (new Date(now.startedAt).getTime() >= cutoff) marks.set(key, "arrived");
        continue;
      }
      // A job we already had: what about it is different.
      let changed = now.type !== before.type || now.location !== before.location;
      for (const name of now.units) {
        if (before.units.has(name)) continue;
        marks.set(flashKey(key, name), "added");
        changed = true;
      }
      for (const name of now.stopped) if (!before.stopped.has(name)) changed = true;
      if (changed) marks.set(key, "changed");
    }
    if (!marks.size) return;

    setFlashing((held) => {
      const updated = new Map(held);
      for (const [key, kind] of marks) updated.set(key, kind);
      return updated;
    });
    for (const key of marks.keys()) {
      const timers = flashTimersRef.current;
      clearTimeout(timers.get(key));
      timers.set(key, setTimeout(() => {
        timers.delete(key);
        setFlashing((held) => {
          if (!held.has(key)) return held;
          const updated = new Map(held);
          updated.delete(key);
          return updated;
        });
      }, FLASH_MS));
    }
  }, [incidents, loading, pagedInRef]);

  // Timers outlive a refresh but must not outlive the board.
  useEffect(() => {
    const timers = flashTimersRef.current;
    return () => { for (const t of timers.values()) clearTimeout(t); };
  }, []);

  return flashing;
}
