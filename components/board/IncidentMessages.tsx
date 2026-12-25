import type { PagerMessage, RawStatus } from "@/lib/types";
import { fmtTime as fmt } from "@/lib/time";

// "09/08 14:32:07" — a job's pages can straddle midnight, so the per-incident
// message log carries the date as well as the clock time.
function fmtStamp(iso: string): string {
  const d = new Date(iso);
  return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")} ${fmt(iso, true)}`;
}

// ── per-incident message log ───────────────────────────────────────────────
// Every pager line the pipeline tied to this incident number: the first page,
// each re-page to another brigade, and the stand-down.

// Only the exceptions are labelled — "on board" is the expected outcome, so
// tagging every line with it would bury the ones worth noticing.
const MSG_STATUS_TAG: Partial<Record<RawStatus, string>> = {
  standdown: "STAND DOWN",
  dropped: "DROPPED",
};

export type MessagesState =
  | { phase: "loading" }
  | { phase: "error" }
  | { phase: "ready"; rows: PagerMessage[] };

export default function IncidentMessages({ state, onRetry }: { state: MessagesState; onRetry: () => void }) {
  if (state.phase === "loading") {
    return <div className="msg-note">Loading messages…</div>;
  }
  if (state.phase === "error") {
    return <div className="msg-note" role="alert">Couldn&apos;t load the messages for this incident. <button className="chip" onClick={onRetry}>Retry</button></div>;
  }
  if (state.rows.length === 0) {
    return (
      <div className="msg-note">
        No pager messages recorded for this incident.
      </div>
    );
  }

  return (
    <ol className="msg-list">
      {state.rows.map((m) => (
        <li key={m.hash} className={`msg ${m.status}`}>
          <div className="msg-meta">
            <span className="msg-time">{fmtStamp(m.receivedAt)}</span>
            {MSG_STATUS_TAG[m.status] && (
              <span className={`raw-status ${m.status}`}>{MSG_STATUS_TAG[m.status]}</span>
            )}
            {m.origin && <span className="msg-origin">{m.origin}</span>}
            {m.agency && <span className="agency-tag">{m.agency}</span>}
            <span className="msg-spacer" />
            {m.sources.map((s) => <span key={s} className="badge">{s}</span>)}
            {m.seenCount > 1 && (
              <span
                className="seen-count"
                title={`Reported ${m.seenCount} times — last at ${fmt(m.lastSeenAt, true)}`}
              >
                ×{m.seenCount}
              </span>
            )}
          </div>
          <div className="raw-line">{m.raw}</div>
        </li>
      ))}
    </ol>
  );
}
