"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
import Clock from "@/components/Clock";
import { mergeEntries } from "@/lib/entries";
import { hasIncidentNumber } from "@/lib/parser";
import BoardTable from "./BoardTable";
import { lastUpdated, readSavedBoard, type SavedBoard as Saved } from "./saved-board";

// How long to wait on a connection that is there but not answering.
const SLOW_MS = 5_000;
const RECHECK_MS = 60_000;
const NOTHING_FLASHING = new Map<string, never>();

/**
 * The last board this device saw, in place of a waiting screen (`children`), for
 * as long as the server can't be reached. Read-only: a job's card needs the
 * network for most of what it adds, and what it doesn't is already on the row.
 *
 * AccessGate renders this only while it has had no answer about the session. Once
 * the server has said no, the copy is already gone (saved-board.ts).
 */
export default function SavedBoard({ failed, children }: { failed: boolean; children: ReactNode }) {
  const [slow, setSlow] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const waiting = failed || slow;

  useEffect(() => {
    const t = setTimeout(() => setSlow(true), SLOW_MS);
    return () => clearTimeout(t);
  }, []);

  useEffect(() => {
    if (!waiting) return;
    // Read again as time passes: it can grow too old to show, and another tab can
    // sign this device out.
    const read = () => setSaved(readSavedBoard());
    read();
    const t = setInterval(read, RECHECK_MS);
    window.addEventListener("storage", read);
    return () => {
      clearInterval(t);
      window.removeEventListener("storage", read);
    };
  }, [waiting]);

  const jobs = useMemo(() => mergeEntries((saved?.incidents ?? []).filter(hasIncidentNumber)), [saved]);
  if (!waiting || !saved) return children;

  return (
    <div className="app">
      <header className="topbar">
        <div className="brand">
          {/* The plain file, which the service worker keeps; next/image's isn't. */}
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/logo.jpg" alt="BelterHub" width={640} height={202} />
        </div>
        <div className="topbar-spacer" />
        <Clock />
      </header>
      <main className="board-main">
        <h1 className="sr-only">Last saved incident board</h1>
        <div className="offline-banner" role="status">
          <strong>{failed ? "Offline" : "Still connecting"}, last updated {lastUpdated(saved.savedAt)}</strong>
          <span>These jobs may have changed, and newer ones are missing. Trying to connect…</span>
        </div>
        <div className="list-wrap">
          <BoardTable jobs={jobs} search="" flashing={NOTHING_FLASHING} canLoadMore={false} autoLoad={false}
            loadingMore={false} pageError={false} onLoadMore={() => {}} />
          {jobs.length === 0 && <div className="empty">There were no incidents on the board.</div>}
        </div>
      </main>
    </div>
  );
}
