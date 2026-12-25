"use client";

import { useEffect, useRef, useState } from "react";
import type { Entry } from "@/lib/entries";
import { dedupeMessages } from "@/lib/incident-messages";
import type { GetToken } from "./api";
import type { MessagesState } from "./IncidentMessages";

/** The pager lines behind an open card. */
export function useIncidentMessages({ inc: { incidentNo }, units }: Entry, getToken: GetToken) {
  const [messages, setMessages] = useState<MessagesState>({ phase: "loading" });
  const [attempt, setAttempt] = useState(0);
  const shownFor = useRef("");
  // A unit joining or standing down means another page went out, so the log is
  // read again to match the card.
  const pages = units.length + units.filter((u) => u.stopped).length;

  // Pulled as soon as the card opens rather than when the tab is picked, so the
  // tab can show how many pages this job has before you go looking.
  useEffect(() => {
    if (!incidentNo) {
      setMessages({ phase: "ready", rows: [] });
      return;
    }
    let active = true;
    // A log already on screen stays there while it is re-read, and if that fails.
    const rereading = shownFor.current === incidentNo;
    if (!rereading) setMessages({ phase: "loading" });
    (async () => {
      try {
        const token = getToken();
        const params = new URLSearchParams({ incidentNo, limit: "200" });
        const res = await fetch(`/api/raw?${params}`, {
          cache: "no-store",
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        if (!res.ok) throw new Error(String(res.status));
        const data = await res.json();
        if (!active) return;
        shownFor.current = incidentNo;
        setMessages({
          phase: "ready",
          rows: dedupeMessages(Array.isArray(data.messages) ? data.messages : []),
        });
      } catch {
        if (active && !rereading) setMessages({ phase: "error" });
      }
    })();
    return () => { active = false; };
  // getToken is a fresh closure on every parent render; re-running on it would
  // refetch for nothing.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incidentNo, pages, attempt]);

  return { messages, retryMessages: () => setAttempt((n) => n + 1) };
}
