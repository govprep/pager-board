import type { Incident } from "@/lib/types";
import { jobKey, mergeById, mergeEntries, type Entry } from "@/lib/entries";

/**
 * The job whose card is open, or that a notification asked for. It keeps rows of
 * its own because the job may not be on the loaded page at all, and because the
 * search it was opened from can be cleared underneath it.
 */
export type OpenJob = {
  no: string;
  rows: Incident[];
  /** Where the last read of the whole job got to; "missing" is the server's word. */
  phase: "loading" | "ready" | "missing" | "error";
};

export type OpenNotice = "loading" | "missing" | "error";

/** What to put on screen for it: the card, or why there isn't one. */
export function cardOf(
  open: OpenJob,
  incidents: Incident[],
): { entry: Entry | null; notice: OpenNotice | null } {
  if (open.phase === "missing") return { entry: null, notice: "missing" };
  const rows = mergeById(open.rows, incidents.filter((i) => jobKey(i) === open.no));
  // Anything to show beats a notice: a failed re-read must not close the card.
  if (rows.length > 0) return { entry: mergeEntries(rows)[0], notice: null };
  // Read successfully and nothing left: its rows were deleted while it was open.
  return { entry: null, notice: open.phase === "ready" ? "missing" : open.phase };
}
