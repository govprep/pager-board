"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { validPrefsBody, type AlertPrefs } from "@/lib/alert-prefs";
import { getAlertStatus } from "@/lib/push-client";

// The areas behind "My areas": the ones this device's alerts use, so there is one
// list to keep up to date and the board agrees with what the phone rings for.

// lib/push-client.ts keeps this copy of the saved preferences, and drops it on
// sign-out. It outlives turning alerts off, and answers before the network does.
const PREFS_KEY = "belterhub.alerts.prefs";

function storedPrefs(): AlertPrefs | null {
  try {
    return validPrefsBody(JSON.parse(localStorage.getItem(PREFS_KEY) ?? "null"));
  } catch {
    return null;
  }
}

export type MyAreas = {
  /** Null when this device has never chosen, or while that isn't known. */
  prefs: AlertPrefs | null;
  status: "loading" | "ready" | "error";
  reload: () => void;
};

/**
 * `wanted` is false until the view is used, so nobody else pays for the request.
 * `alerts` holds the header's alert control, whose dialog is where areas are
 * changed: they are read again each time it closes.
 */
export function useMyAreas(wanted: boolean, alerts: RefObject<HTMLElement | null>): MyAreas {
  const [state, setState] = useState<Omit<MyAreas, "reload">>({ prefs: null, status: "loading" });
  const latest = useRef(0);

  const reload = useCallback(async () => {
    const turn = ++latest.current;
    const stored = storedPrefs();
    setState((held) => ({ prefs: stored ?? held.prefs, status: stored ? "ready" : "loading" }));
    let next: Omit<MyAreas, "reload">;
    try {
      const { prefs, chosen } = await getAlertStatus();
      next = { prefs: chosen ? prefs : storedPrefs(), status: "ready" };
    } catch {
      next = { prefs: stored, status: stored ? "ready" : "error" };
    }
    if (turn === latest.current) setState(next);
  }, []);

  useEffect(() => {
    if (!wanted) return;
    void reload();
    const slot = alerts.current;
    if (!slot) return;
    const observer = new MutationObserver((changes) => {
      const closed = changes.some(({ removedNodes }) =>
        [...removedNodes].some((node) => node instanceof Element && node.classList.contains("modal-overlay")));
      if (closed) void reload();
    });
    observer.observe(slot, { childList: true });
    return () => observer.disconnect();
  }, [wanted, reload, alerts]);

  return { ...state, reload: () => void reload() };
}
