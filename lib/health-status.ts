// Turns feeder_health rows and push counts into something a person can act on.
// Pure: shared by the API, the panel and the feeder's own outage warnings, so
// all three always agree about what counts as broken.

export type HealthStatus = "ok" | "quiet" | "failing" | "off" | "stale";

/** One feeder_health row. */
export interface HealthRow {
  source: string;
  last_ok_at: string | null;
  last_message_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  /** off: why it is switched off. retryAt: next attempt, when backing off. */
  detail: { off?: string; retryAt?: string; startedAt?: string; stoppedAt?: string; messages?: number };
  updated_at: string;
}

export interface SourceHealth {
  source: string;
  label: string;
  status: HealthStatus;
  reason: string;
  lastOkAt: string | null;
  lastMessageAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  /** How long it has been broken; null if it isn't, or has never worked. */
  failingForMs: number | null;
}

export interface PushCounts {
  sent: number;
  failed: number;
  /** Ran out of time before we managed to hand it to the push service. */
  expired: number;
  pending: number;
  oldestPendingSeconds: number | null;
  medianLatencySeconds: number | null;
}

export interface Problem { key: string; title: string; detail: string }

export interface HealthReport {
  overall: { level: "ok" | "warning" | "down"; sentence: string };
  problems: Problem[];
  feeder: { upAt: string | null; startedAt: string | null; stale: boolean };
  sources: SourceHealth[];
}

const MIN = 60_000;
const HOUR = 60 * MIN;

export const FEEDER_SOURCE = "_feeder";
export const FLUSH_MS = 30_000;
/** Six missed saves: longer than a restart, short enough to matter. */
export const FEEDER_STALE_MS = 3 * MIN;

/**
 * failAfterMs: how long without contact (a good poll, or a live socket) before
 * it is a fault. Contact does not depend on traffic, so this is safe overnight.
 * quietAfterMs: how long without a page before we remark on it. Never a fault.
 *
 * health-status.test.ts ties these to the pollers' own constants, which can't be
 * imported here without dragging the feeder into the web bundle.
 */
export const SOURCE_RULES: Record<string, { label: string; failAfterMs: number; quietAfterMs: number }> = {
  // Polls every 15 s: 20 misses.
  pagermon: { label: "Own PagerMon", failAfterMs: 5 * MIN, quietAfterMs: 2 * HOUR },
  // A stream reopened every 30 s; after a fault, tries are at most 90 s apart.
  rfspager: { label: "rfspager.app", failAfterMs: 10 * MIN, quietAfterMs: 2 * HOUR },
  // Sockets redial at most every 30 s and are checked every 60 s.
  pocsag: { label: "pocsag.net", failAfterMs: 10 * MIN, quietAfterMs: 2 * HOUR },
  // Longest natural lull seen is 83 min.
  "pager-feed": { label: "pager-feed.net", failAfterMs: 10 * MIN, quietAfterMs: 90 * MIN },
  // Polls every 60 s: 10 misses.
  forcequit: { label: "forcequit.xyz", failAfterMs: 10 * MIN, quietAfterMs: 2 * HOUR },
  // Backs off 1, 2, 4, 8 min: four attempts before it counts.
  telegram: { label: "Telegram", failAfterMs: 20 * MIN, quietAfterMs: 2 * HOUR },
};
const DEFAULT_RULE = { failAfterMs: 10 * MIN, quietAfterMs: 2 * HOUR };

/**
 * A whole day with contact but no pages IS a fault: no night lasts that long, and
 * a socket whose far end has stopped sending looks healthy in every other way
 * (see the watchdog note in feeder/sources/pagermon-live.ts).
 */
export const SILENT_FAIL_MS = 24 * HOUR;
/** Don't blame a source for pages missed while the feeder itself was down. */
const SILENT_MIN_UPTIME_MS = 2 * HOUR;

export function duration(ms: number): string {
  const mins = Math.max(0, Math.round(ms / MIN));
  if (mins < 1) return "under a minute";
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 48) return mins % 60 && hours < 6 ? `${hours} h ${mins % 60} min` : `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

export function explainError(raw: string): string {
  if (/wait of \d+ seconds|flood/i.test(raw))
    return "Telegram has told us to slow down, and the feeder is waiting as asked. Restarting it makes the wait longer.";
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(raw)) return `Its web address can't be looked up (DNS): ${raw}.`;
  if (/ECONNREFUSED/i.test(raw)) return `The connection was refused. If it uses a proxy, check the proxy is running: ${raw}.`;
  if (/HTTP 40[13]|\((401|403)\)/.test(raw)) return `It is refusing us: ${raw}.`;
  if (/timed? ?out|ETIMEDOUT/i.test(raw)) return `It didn't answer in time: ${raw}.`;
  return `Last error: ${raw}.`;
}

const at = (iso: string | null | undefined): number | null => {
  const n = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(n) ? n : null;
};

function feederHealth(feeder: HealthRow | undefined, now: number) {
  const upAt = at(feeder?.last_ok_at);
  return { upAt, startedAt: at(feeder?.detail.startedAt), stale: upAt === null || now - upAt > FEEDER_STALE_MS };
}

export function sourceHealth(row: HealthRow, feeder: HealthRow | undefined, now: number): SourceHealth {
  const rule = SOURCE_RULES[row.source] ?? { label: row.source, ...DEFAULT_RULE };
  const result = (status: HealthStatus, reason: string, failingForMs: number | null = null): SourceHealth => ({
    source: row.source, label: rule.label, status, reason, failingForMs,
    lastOkAt: row.last_ok_at, lastMessageAt: row.last_message_at,
    lastError: row.last_error, lastErrorAt: row.last_error_at,
  });

  if (row.detail.off) return result("off", row.detail.off);
  const f = feederHealth(feeder, now);
  if (f.stale) return result("stale", "Unknown: the feeder has stopped reporting.");

  const upFor = f.startedAt === null ? 0 : now - f.startedAt;
  const okAt = at(row.last_ok_at);
  const errorAt = at(row.last_error_at);
  const erroring = errorAt !== null && (okAt === null || errorAt > okAt);
  const retryAt = at(row.detail.retryAt);
  const next = retryAt !== null && retryAt > now ? ` Next try in ${duration(retryAt - now)}.` : "";
  const why = erroring && row.last_error ? ` ${explainError(row.last_error)}${next}` : "";

  if (okAt === null) {
    if (erroring) return result("failing", `Never connected.${why}`);
    return upFor < rule.failAfterMs
      ? result("quiet", "Starting up; no contact yet.")
      : result("failing", "Has not made contact since the feeder started.");
  }
  if (now - okAt > rule.failAfterMs) {
    if (!erroring && upFor < rule.failAfterMs) return result("quiet", "Reconnecting after a feeder restart.");
    return result("failing", `No contact for ${duration(now - okAt)}.${why}`, now - okAt);
  }

  const messageAt = at(row.last_message_at);
  const silentFor = now - (messageAt ?? f.startedAt ?? now);
  if (silentFor > SILENT_FAIL_MS && upFor > SILENT_MIN_UPTIME_MS)
    return result("failing", `Connected, but no pages for ${duration(silentFor)}. It has probably stopped sending.`, silentFor);
  const retrying = erroring ? " The last attempt failed; retrying." : "";
  if (messageAt === null) return result("quiet", `Connected; no pages yet.${retrying}`);
  if (silentFor > rule.quietAfterMs)
    return result("quiet", `Connected; no pages for ${duration(silentFor)}. Normal overnight.${retrying}`);
  return result("ok", `Working. Last page ${duration(silentFor)} ago.${retrying}`);
}

/**
 * One phone that is switched off, or one flaky endpoint, is not an outage: it
 * takes several bad rows, and for failures a real share of the total.
 */
export function pushProblem(p: PushCounts): Problem | null {
  const lost = p.failed + p.expired;
  if (lost >= 3 && lost / (lost + p.sent) >= 0.2)
    return { key: "push", title: "Alerts are failing to send", detail: `${lost} of ${lost + p.sent} recent alerts did not go out.` };
  // The queue drains every few seconds, so ten minutes is a long way behind.
  if (p.pending >= 3 && (p.oldestPendingSeconds ?? 0) >= 600)
    return { key: "push", title: "Alerts are backed up", detail: `${p.pending} alerts are waiting, the oldest for ${duration(p.oldestPendingSeconds! * 1000)}.` };
  return null;
}

const ORDER: Record<HealthStatus, number> = { failing: 0, stale: 1, quiet: 2, ok: 3, off: 4 };

export function buildReport(rows: HealthRow[], push: PushCounts, now: number): HealthReport {
  const feederRow = rows.find((r) => r.source === FEEDER_SOURCE);
  const f = feederHealth(feederRow, now);
  const sources = rows.filter((r) => r.source !== FEEDER_SOURCE)
    .map((r) => sourceHealth(r, feederRow, now))
    .sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.label.localeCompare(b.label));

  const problems: Problem[] = [];
  if (f.stale) {
    const stoppedAt = at(feederRow?.detail.stoppedAt);
    problems.push({
      key: FEEDER_SOURCE,
      title: "The feeder has stopped",
      detail: f.upAt === null ? "It has never reported in."
        : `Last heard from ${duration(now - f.upAt)} ago${stoppedAt ? ", when it was shut down normally" : ""}. It can't send a warning about itself.`,
    });
  }
  const pushBad = pushProblem(push);
  if (pushBad) problems.push(pushBad);
  const failing = sources.filter((s) => s.status === "failing");
  problems.push(...failing.map((s) => ({ key: s.source, title: `${s.label} is failing`, detail: s.reason })));

  const active = sources.filter((s) => s.status !== "off");
  const n = active.length;
  const overall = ((): HealthReport["overall"] => {
    if (f.stale) return { level: "down", sentence: "The feeder has stopped, so new jobs and alerts are not coming through." };
    if (failing.length === n) return { level: "down", sentence: n ? "Every source is failing, so new jobs are not coming in." : "No sources are switched on." };
    const some = `${failing.length} of ${n} sources ${failing.length === 1 ? "is" : "are"} failing`;
    if (pushBad) return { level: "warning", sentence: failing.length ? `${pushBad.title}, and ${some}.` : `${pushBad.title}. Jobs are still coming in.` };
    if (failing.length) return { level: "warning", sentence: `${some}. Jobs are still coming in from the rest.` };
    return { level: "ok", sentence: `Everything is working: ${n} source${n === 1 ? "" : "s"} in contact.` };
  })();

  const iso = (n: number | null) => (n === null ? null : new Date(n).toISOString());
  return { overall, problems, feeder: { upAt: iso(f.upAt), startedAt: iso(f.startedAt), stale: f.stale }, sources };
}
