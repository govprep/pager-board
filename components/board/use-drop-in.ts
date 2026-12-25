"use client";

import { useLayoutEffect, useRef, type RefObject } from "react";
import { dropPlan, justArrived, type RowBox } from "./drop-plan";
import type { FlashKind } from "./use-flash";

// Shorter than the 500ms a new row waits before its first blue blink (see
// row-new-pulse in app/styles/board.css), so it has landed before it flashes.
const DROP_MS = 450;
const LANDS_AT = 0.7; // the rest is the bounce
const BOUNCE_PX = 5;
const FALL = "cubic-bezier(0.5, 0, 0.9, 0.7)";

const up = (px: number) => `translateY(${-px}px)`;

/**
 * Drops a job that has just been paged from the top of the list into its place,
 * while the rows below move down to let it in. What counts as just paged is
 * use-flash.ts's decision, so a first load, a scroll into history and a search
 * never drop anything.
 *
 * Layout effects throughout: the row must be lifted before it is first painted,
 * or it shows in its place for a frame and then jumps up to fall.
 */
export function useDropIn(
  tableRef: RefObject<HTMLTableElement | null>,
  flashing: ReadonlyMap<string, FlashKind>,
  searching: boolean,
) {
  const arrivedRef = useRef<ReadonlySet<string>>(new Set());

  useLayoutEffect(() => {
    const arrived = new Set([...flashing].filter(([, kind]) => kind === "arrived").map(([key]) => key));
    // Remembered even when nothing is played, so a job hidden by a filter or a
    // search when it was paged doesn't fall later, when that is cleared.
    const fresh = justArrived(arrived, arrivedRef.current);
    arrivedRef.current = arrived;

    const table = tableRef.current;
    const list = table?.parentElement;
    if (!table || !list || fresh.size === 0 || searching) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    // offsetTop rather than getBoundingClientRect: it ignores a drop still playing.
    const elements = new Map<string, HTMLTableRowElement>();
    const rows: RowBox[] = [];
    for (const el of table.querySelectorAll<HTMLTableRowElement>("tr[data-job]")) {
      const key = el.dataset.job!;
      elements.set(key, el);
      rows.push({ key, top: table.offsetTop + el.offsetTop, height: el.offsetHeight });
    }

    const plan = dropPlan(rows, fresh, { scrollTop: list.scrollTop, height: list.clientHeight });
    for (const [key, from] of plan) {
      elements.get(key)!.animate(
        fresh.has(key)
          ? [
              // Solid on the way down, or the rows it passes show through its text.
              { transform: up(from), backgroundColor: "var(--surface-2)", easing: FALL },
              { transform: up(0), offset: LANDS_AT, easing: "ease-out" },
              { transform: up(BOUNCE_PX), offset: (1 + LANDS_AT) / 2, easing: "ease-in" },
              { transform: up(0), backgroundColor: "var(--surface-2)" },
            ]
          : [
              { transform: up(from), easing: FALL },
              { transform: up(0), offset: LANDS_AT },
              { transform: up(0) },
            ],
        { duration: DROP_MS },
      );
    }
  }, [flashing, searching, tableRef]);
}
