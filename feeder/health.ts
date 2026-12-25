import type { SupabaseClient } from "@supabase/supabase-js";
import { FEEDER_SOURCE, FLUSH_MS, type HealthRow } from "../lib/health-status";

// What each source last managed to do, kept in memory and saved every 30 s.
//
// The record* calls sit in the pollers' hot paths, so they are synchronous, do no
// I/O and never throw: watching the feeder must not be able to break it.

interface State {
  okAt: number | null;
  messageAt: number | null;
  error: string | null;
  errorAt: number | null;
  detail: HealthRow["detail"];
}

/** A slow save is abandoned rather than allowed to block every later one. */
const SAVE_TIMEOUT_MS = 15_000;
/** pm2 sends SIGKILL 1.6 s after its first signal, so be gone before that. */
export const SHUTDOWN_LIMIT_MS = 1_200;

/**
 * One line of an error. Node's fetch says only "fetch failed" and engine.io only
 * "xhr poll error", keeping the reason in `cause` / `description`. Proxy URLs can
 * carry a login, and this text is stored and shown.
 */
export function cleanError(err: unknown): string {
  try {
    const e = err as { message?: unknown; cause?: { code?: unknown; message?: unknown }; description?: unknown } | null;
    const text = typeof e?.message === "string" ? e.message : String(err);
    const d = e?.description as { code?: unknown; message?: unknown } | string | number | undefined;
    const why = e?.cause?.code ?? e?.cause?.message ?? (typeof d === "object" ? d?.code ?? d?.message : d);
    const full = why && !text.includes(String(why)) ? `${text} (${String(why)})` : text;
    return full.replace(/\/\/[^/\s@"]*@/g, "//").replace(/\s+/g, " ").trim().slice(0, 300) || "unknown error";
  } catch {
    return "unknown error";
  }
}

/** The newest page time in a batch, for backlogs that are not fresh news. */
export function newestPage(lines: { receivedAt?: string }[]): number | undefined {
  const times = lines.map((l) => Date.parse(l.receivedAt ?? "")).filter(Number.isFinite);
  return times.length ? Math.max(...times) : undefined;
}

const toMs = (iso: string | null | undefined): number | null => {
  const n = Date.parse(iso ?? "");
  return Number.isFinite(n) ? n : null;
};
const toIso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

function within<T>(p: PromiseLike<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    Promise.resolve(p),
    new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("save timed out")), ms); }),
  ]).finally(() => clearTimeout(timer));
}

export function createHealth(now: () => number = Date.now) {
  const startedAt = now();
  const states = new Map<string, State>();
  let stoppedAt: number | null = null;
  let loaded = false;
  let complained = false;

  function state(source: string): State {
    let s = states.get(source);
    if (!s) states.set(source, (s = { okAt: null, messageAt: null, error: null, errorAt: null, detail: {} }));
    return s;
  }

  /** In contact: a poll that was answered, or a socket that is connected. */
  function recordOk(source: string): void {
    const s = state(source);
    s.okAt = now();
    delete s.detail.off;
    delete s.detail.retryAt;
  }

  /** `at` is the page's own time, for a backlog read at startup. */
  function recordMessage(source: string, n: number, at?: number): void {
    if (!(n > 0)) return;
    recordOk(source);
    const s = state(source);
    s.messageAt = Math.max(s.messageAt ?? 0, Math.min(at ?? now(), now()));
    s.detail.messages = (s.detail.messages ?? 0) + n;
  }

  /** `retryAt`: when the source will next try, if it is backing off. */
  function recordError(source: string, err: unknown, retryAt?: number): void {
    const s = state(source);
    s.error = cleanError(err);
    s.errorAt = now();
    delete s.detail.off;
    if (retryAt !== undefined) s.detail.retryAt = new Date(retryAt).toISOString();
  }

  /** Not running by choice: no proxy, no credentials. Not a fault. */
  function recordOff(source: string, reason: string): void {
    state(source).detail.off = reason;
  }

  function rows(): HealthRow[] {
    const updated_at = new Date(now()).toISOString();
    const row = (source: string, s: State): HealthRow => ({
      source, last_ok_at: toIso(s.okAt), last_message_at: toIso(s.messageAt),
      last_error: s.error, last_error_at: toIso(s.errorAt), detail: { ...s.detail }, updated_at,
    });
    return [
      row(FEEDER_SOURCE, {
        okAt: now(), messageAt: null, error: null, errorAt: null,
        detail: { startedAt: new Date(startedAt).toISOString(), ...(stoppedAt ? { stoppedAt: new Date(stoppedAt).toISOString() } : {}) },
      }),
      ...[...states].map(([source, s]) => row(source, s)),
    ];
  }

  /** Pick up where the last process left off, under whatever we know already. */
  async function load(db: SupabaseClient, sources: string[]): Promise<void> {
    const { data, error } = await db.from("feeder_health").select("*");
    if (error) throw new Error(error.message);
    for (const old of (data ?? []) as HealthRow[]) {
      if (old.source === FEEDER_SOURCE) continue;
      // A source dropped from the code would otherwise look dead forever.
      if (!sources.includes(old.source) && !states.has(old.source)) recordOff(old.source, "No longer part of the feeder.");
      const s = state(old.source);
      s.okAt ??= toMs(old.last_ok_at);
      s.messageAt = Math.max(s.messageAt ?? 0, toMs(old.last_message_at) ?? 0) || null;
      if (s.errorAt === null) { s.error = old.last_error; s.errorAt = toMs(old.last_error_at); }
    }
    sources.forEach(state);
    loaded = true;
  }

  async function flush(db: SupabaseClient, sources: string[]): Promise<void> {
    try {
      // Never save before the load has worked: whole rows are written, so that
      // would wipe "last worked at" for every source not heard from yet.
      if (!loaded) await within(load(db, sources), SAVE_TIMEOUT_MS);
      const { error } = await within(db.from("feeder_health").upsert(rows(), { onConflict: "source" }), SAVE_TIMEOUT_MS);
      if (error) throw new Error(error.message);
      complained = false;
    } catch (err) {
      // Once per outage, not every 30 s.
      if (!complained) console.error("[health] could not save:", cleanError(err));
      complained = true;
    }
  }

  /** Save now and every 30 s. Returns a final save for shutdown. */
  function start(db: SupabaseClient, sources: string[]): () => Promise<void> {
    void flush(db, sources);
    const timer = setInterval(() => void flush(db, sources), FLUSH_MS);
    return async () => {
      clearInterval(timer);
      stoppedAt = now();
      await flush(db, sources);
    };
  }

  return { recordOk, recordMessage, recordError, recordOff, rows, flush, start };
}

/** The feeder's own instance; the sources use the functions below. */
export const health = createHealth();
export const { recordOk, recordMessage, recordError, recordOff } = health;

/**
 * Save on the way out, then go. Bounded, because a hung save would leave pm2 to
 * kill us; a second signal exits at once.
 */
export function installShutdown(
  proc: Pick<NodeJS.Process, "on" | "exit">,
  stop: () => Promise<void>,
  limitMs = SHUTDOWN_LIMIT_MS,
): void {
  let stopping = false;
  const onSignal = () => {
    if (stopping) { proc.exit(0); return; }
    stopping = true;
    const limit = setTimeout(() => proc.exit(0), limitMs);
    void stop().catch(() => {}).then(() => { clearTimeout(limit); proc.exit(0); });
  };
  proc.on("SIGTERM", onSignal);
  proc.on("SIGINT", onSignal);
}
