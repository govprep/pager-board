"use client";

import { useEffect, useRef, useState } from "react";
import type { Entry } from "@/lib/entries";
import { arrivalMessage } from "./board-view";
import type { FlashKind } from "./use-flash";

// A job is paged to its brigades over a few seconds, and a storm pages many jobs
// at once. Wait for the burst to finish, then leave a gap before speaking again.
const SETTLE_MS = 1_500;
const GAP_MS = 15_000;

/**
 * What to tell a screen reader about new jobs: one sentence per burst. Only
 * arrivals. A unit joining a job is flashed but not spoken, or a big job would
 * never stop talking.
 */
export function useArrivalMessage(
  flashing: ReadonlyMap<string, FlashKind>,
  find: (key: string) => Entry | undefined,
): string {
  const [message, setMessage] = useState("");
  const heard = useRef(new Set<string>());
  const waiting = useRef<string[]>([]);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const spokeAt = useRef(0);
  const findRef = useRef(find);
  findRef.current = find;

  useEffect(() => {
    for (const [key, kind] of flashing) {
      if (kind !== "arrived" || heard.current.has(key)) continue;
      heard.current.add(key);
      waiting.current.push(key);
    }
    if (!waiting.current.length || timer.current) return;
    timer.current = setTimeout(() => {
      timer.current = null;
      spokeAt.current = Date.now();
      const arrived = waiting.current.flatMap((key) => findRef.current(key) ?? [])
        .sort((a, b) => Date.parse(b.inc.receivedAt) - Date.parse(a.inc.receivedAt));
      waiting.current = [];
      if (arrived.length) setMessage(arrivalMessage(arrived));
    }, Math.max(SETTLE_MS, spokeAt.current + GAP_MS - Date.now()));
  }, [flashing]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  }, []);

  return message;
}
