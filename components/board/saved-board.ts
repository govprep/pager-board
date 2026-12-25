import type { Incident } from "@/lib/types";

// The last board this device saw, kept so that opening the app without a
// connection shows something, marked with its age, instead of nothing.
//
// It is incident data at rest on a phone, so it is small, short-lived, and tied to
// the session: nothing is written until the server has granted one, and both the
// copy and the permission to write go when the device signs out or the server says
// its access has ended. The permission is kept in storage rather than in memory
// because another tab can outlive the sign-out by a few seconds, and mustn't put
// back what was just cleared.

const BOARD_KEY = "belterhub.board.last";
const ALLOWED_KEY = "belterhub.board.may-keep";
const VERSION = 1;

/** The newest page, which is what the board opens on. */
export const MAX_ROWS = 200;
/** In characters. localStorage gives a site about five million for everything. */
export const MAX_SIZE = 600_000;
export const MAX_AGE_MS = 24 * 60 * 60_000;

export type SavedBoard = { savedAt: number; incidents: Incident[] };

/** The server has granted this device a session. */
export function allowSavedBoard(): void {
  try {
    localStorage.setItem(ALLOWED_KEY, "1");
  } catch {
    /* storage blocked: there will be no offline board */
  }
}

/** Signed out, or the server says this device's access has ended. */
export function forgetSavedBoard(): void {
  // Separately, so that one failing can't leave the other behind.
  for (const key of [ALLOWED_KEY, BOARD_KEY]) {
    try {
      localStorage.removeItem(key);
    } catch {
      /* storage blocked: nothing was kept there either */
    }
  }
}

/** Keep the newest rows, as of a read of the server that succeeded at `savedAt`. */
export function saveBoard(incidents: Incident[], savedAt: number): void {
  try {
    if (localStorage.getItem(ALLOWED_KEY) !== "1") return;
    let rows = incidents.slice(0, MAX_ROWS);
    let text = "";
    do {
      text = JSON.stringify({ version: VERSION, savedAt, incidents: rows });
      if (text.length <= MAX_SIZE) break;
      rows = rows.slice(0, Math.floor(rows.length / 2));
    } while (rows.length > 0);
    localStorage.setItem(BOARD_KEY, text);
  } catch {
    // Full or blocked. Whatever was kept before is still marked with its own age.
  }
}

const isRow = (row: Partial<Incident> | null): row is Incident =>
  !!row && [row.id, row.incidentNo, row.type, row.unit, row.location, row.raw, row.receivedAt].every((v) => typeof v === "string");

/** The kept board, or null when there is none that may be shown. */
export function readSavedBoard(now = Date.now()): SavedBoard | null {
  try {
    if (localStorage.getItem(ALLOWED_KEY) !== "1") return null;
    const saved = JSON.parse(localStorage.getItem(BOARD_KEY) ?? "null");
    if (saved?.version !== VERSION || !Array.isArray(saved.incidents) || !saved.incidents.every(isRow)) return null;
    // A time in the future is a clock that has been changed: its age is unknown.
    const age = now - saved.savedAt;
    if (!(age >= -60_000 && age <= MAX_AGE_MS)) {
      localStorage.removeItem(BOARD_KEY);
      return null;
    }
    return { savedAt: saved.savedAt, incidents: saved.incidents };
  } catch {
    return null;
  }
}

/** "14:32", or "Thu 24 Dec, 14:32" when that wasn't today. */
export function lastUpdated(at: number, now = Date.now()): string {
  const then = new Date(at);
  const time = then.toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (then.toDateString() === new Date(now).toDateString()) return time;
  return `${then.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" })}, ${time}`;
}
