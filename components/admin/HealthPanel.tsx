"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { authenticatedFetch } from "@/lib/session-client";
import { duration, type HealthStatus } from "@/lib/health-status";
import type { HealthResponse } from "@/lib/health-handler";
import "./health.css";

const REFRESH_MS = 30_000;

// Shape and word carry the meaning; colour only repeats it.
const STATUS: Record<HealthStatus, { icon: string; word: string }> = {
  ok: { icon: "✓", word: "OK" },
  quiet: { icon: "–", word: "Quiet" },
  failing: { icon: "✕", word: "Failing" },
  stale: { icon: "?", word: "Unknown" },
  off: { icon: "○", word: "Off" },
};
const LEVEL = { ok: "✓", warning: "!", down: "✕" } as const;

const seconds = (s: number | null) =>
  s === null ? "–" : s < 60 ? `${s} s` : duration(s * 1000);

export default function HealthPanel() {
  const [data, setData] = useState<HealthResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadedAt, setLoadedAt] = useState(0);
  const [now, setNow] = useState(0);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(async () => {
    if (request.current) return;
    const mine = (request.current = new AbortController());
    setLoading(true);
    // A phone waking up can leave a request hanging; don't let it block the rest.
    const limit = setTimeout(() => mine.abort(), 20_000);
    try {
      const res = await authenticatedFetch("/api/health", { signal: mine.signal });
      if (!res.ok) throw new Error(res.status === 401 || res.status === 403
        ? "This device isn't allowed to see feeder health."
        : "Couldn't load feeder health.");
      const body = (await res.json()) as HealthResponse;
      if (request.current !== mine) return;
      setData(body);
      setError("");
      setLoadedAt(Date.now());
    } catch (err) {
      if (request.current !== mine) return;
      setError(mine.signal.aborted ? "Feeder health took too long to load."
        : err instanceof TypeError ? "Couldn't reach the server. Check your connection."
        : (err as Error).message);
    } finally {
      clearTimeout(limit);
      if (request.current === mine) {
        request.current = null;
        setLoading(false);
        setNow(Date.now());
      }
    }
  }, []);

  useEffect(() => {
    let last = 0;
    const tick = () => {
      if (document.hidden) return;
      last = Date.now();
      void load();
    };
    const onVisible = () => {
      if (Date.now() - last >= REFRESH_MS) tick();
    };
    tick();
    const timer = setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
      const pending = request.current;
      request.current = null;
      pending?.abort();
    };
  }, [load]);

  return (
    <section className="health" aria-labelledby="health-title">
      <div className="health-head">
        <h2 id="health-title">Feeder health</h2>
        <button type="button" className="health-refresh" onClick={() => void load()} disabled={loading}>
          {loading ? "Checking…" : "Refresh"}
        </button>
      </div>

      {error && (
        <p className="health-error" role="alert">
          {error}
          {data && ` Showing what we knew ${duration(now - loadedAt)} ago.`}
        </p>
      )}
      {!data && !error && <p className="health-note" role="status">Checking the feeder…</p>}
      {data && <Report data={data} />}
    </section>
  );
}

function Report({ data }: { data: HealthResponse }) {
  const { overall, problems, sources, push } = data;
  return (
    <>
      <p className={`health-overall is-${overall.level}`} role="status">
        <span className="health-icon" aria-hidden="true">{LEVEL[overall.level]}</span>
        <span>{overall.sentence}</span>
      </p>

      {problems.length > 0 && (
        <>
          <h3>Problems</h3>
          <ul className="health-list">
            {problems.map((p) => (
              <li key={p.key} className="health-problem">
                <strong>{p.title}</strong>
                <p>{p.detail}</p>
              </li>
            ))}
          </ul>
        </>
      )}

      <h3>Alerts, last 24 hours</h3>
      <dl className="health-push">
        <div><dt>Sent</dt><dd>{push.sent24h}</dd></div>
        <div><dt>Failed</dt><dd>{push.failed24h + push.expired24h}</dd></div>
        <div><dt>Waiting now</dt><dd>{push.pending}</dd></div>
        <div><dt>Usual delay</dt><dd>{seconds(push.medianLatencySeconds)}</dd></div>
      </dl>

      <h3>Sources</h3>
      {sources.length === 0 && <p className="health-note">No source has reported yet.</p>}
      <ul className="health-list">
        {sources.map((s) => (
          <li key={s.source} className="health-source">
            <span className="health-name">{s.label}</span>
            <span className={`health-status is-${s.status}`}>
              <span aria-hidden="true">{STATUS[s.status].icon}</span> {STATUS[s.status].word}
            </span>
            <p>{s.reason}</p>
          </li>
        ))}
      </ul>
    </>
  );
}
