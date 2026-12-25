import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import webpush from "web-push";
import { isPushEndpoint, isPushKey } from "../lib/push-validation";
import type { PushNote } from "./push-rules";

// The durable half of alerting: rows in push_deliveries go out, whatever happens
// to the process, the network or the push service in between.
//
//   enqueue  one row per (device, thing to tell it); the unique dedupe_key is
//            what makes a second attempt to say the same thing a no-op.
//   claim    claim_push_deliveries() leases due rows, so the feeder and the
//            daily-digest script can drain the same table without both sending.
//   send     outcome is written back: sent, failed, or still pending with a
//            later next_attempt_at.
//
// Delivery is at-least-once. If the process dies between the push service
// accepting a note and that being recorded, the lease lapses and it goes again;
// the shared `tag` makes the repeat replace the first on the phone. The other
// order would lose callouts instead.

const CLAIM_BATCH = 100;
const LEASE_SECONDS = 60;
/** Idle-socket timeout handed to web-push… */
const SOCKET_TIMEOUT_MS = 10_000;
/** …and a hard ceiling, for a service that trickles bytes and is never idle. */
const SEND_DEADLINE_MS = 15_000;
// A send may only start while its lease will outlive it. Past this the row is
// about to become claimable again, and starting would risk sending it twice.
const START_WITHIN_MS = LEASE_SECONDS * 1000 - SEND_DEADLINE_MS - 5_000;
/** Per push service, so one that hangs uses up only its own slots. */
const SENDS_PER_HOST = 20;
const DB_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 120_000;
/** How long before an alert lapses its last try is made. */
const LAST_TRY_MS = 60_000;

export interface DeliveryRow {
  device_id: string;
  group_key: string;
  kind: "new" | "update" | "broadcast";
  dedupe_key: string;
  /**
   * The note, plus `rows`: the incident row ids it told the device about. That
   * is bookkeeping for the fan-out (see push.ts) and is never sent to a phone.
   */
  payload: PushNote & { rows?: string[] };
  status?: "pending" | "suppressed";
  expires_at: string;
}

interface Claimed {
  id: number;
  device_id: string;
  kind: string;
  payload: Partial<PushNote> | null;
  attempts: number;
  expires_at: string;
}

interface Endpoint {
  endpoint: string;
  p256dh: string;
  auth: string;
  device_id: string;
}

type Outcome =
  | { kind: "sent"; status: number }
  | { kind: "gone"; status: number; error: string }
  | { kind: "rejected"; status: number | null; error: string }
  | { kind: "retry"; status: number | null; error: string; retryAfterMs: number }
  | { kind: "late" }; // never started: the lease was too close to lapsing

export function within<T>(work: PromiseLike<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
  });
  return Promise.race([Promise.resolve(work), limit]).finally(() => clearTimeout(timer));
}

/**
 * Await a Supabase call, turning both an error result and a hang into a throw.
 * `T` is what the caller selected; nothing generates types for this schema.
 */
export async function run<T>(
  what: string,
  query: PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T> {
  const { data, error } = await within(query, DB_TIMEOUT_MS, what);
  if (error) throw new Error(`${what}: ${error.message}`);
  return data as T;
}

export const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** ≤32 base64url characters: an undelivered note is replaced by the next on its topic. */
export function topicFor(tag: string): string {
  return createHash("sha256").update(tag).digest("base64url").slice(0, 32);
}

/** Retry-After is either seconds or an HTTP date. 0 when absent or unreadable. */
export function retryAfterMs(value: unknown, now = Date.now()): number {
  if (typeof value !== "string" && typeof value !== "number") return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const at = Date.parse(String(value));
  return Number.isFinite(at) ? Math.max(0, at - now) : 0;
}

/** 5s, 10s, 20s … 2min, give or take 20% so a burst doesn't retry in step. */
export function backoffMs(attempts: number): number {
  const base = Math.min(5_000 * 2 ** Math.max(0, attempts - 1), MAX_BACKOFF_MS);
  return base * (0.8 + Math.random() * 0.4);
}

/** Runs at most `limit` jobs at once; the rest wait their turn. */
function makeLane(limit: number) {
  const waiting: Array<() => void> = [];
  let active = 0;
  return async function <T>(job: () => Promise<T>): Promise<T> {
    if (active >= limit) await new Promise<void>((go) => waiting.push(go));
    else active++;
    try {
      return await job();
    } finally {
      const next = waiting.shift();
      if (next) next(); // hands over this slot, so `active` is unchanged
      else active--;
    }
  };
}

export class PushQueue {
  private lanes = new Map<string, ReturnType<typeof makeLane>>();
  private inFlight = new Set<Promise<void>>();
  private claiming: Promise<void> | null = null;
  private again = false;
  // Sent, but the ledger couldn't be told. If such a row is claimed again it is
  // recorded, not re-sent.
  private unrecorded = new Map<number, Record<string, unknown>>();

  private stopping = false;

  constructor(private db: SupabaseClient) {}

  /**
   * Add rows; ones already in the ledger are left exactly as they are. Throws if
   * any couldn't be added, but only after adding all that could: a batch is one
   * statement, so a single device deleted a moment ago would otherwise take
   * everyone else's callout down with it.
   */
  async enqueue(rows: DeliveryRow[]): Promise<void> {
    for (let i = 0; i < rows.length; i += 500) {
      const part = rows.slice(i, i + 500);
      try {
        await this.insert(part);
      } catch (err) {
        if (part.length === 1) throw err;
        const lane = makeLane(10);
        const results = await Promise.allSettled(part.map((r) => lane(() => this.insert([r]))));
        const refused = results.filter((r) => r.status === "rejected");
        if (refused.length) throw new Error(`${refused.length} of ${part.length} not queued: ${message(refused[0].reason)}`);
      }
    }
  }

  private async insert(rows: DeliveryRow[]): Promise<void> {
    await run("enqueue", this.db.from("push_deliveries").upsert(
      // Every row spells out the same columns: PostgREST takes the column list
      // from the batch and would null any that only some rows carried.
      rows.map((r) => ({ ...r, status: r.status ?? "pending" })),
      { onConflict: "device_id,dedupe_key", ignoreDuplicates: true },
    ));
  }

  /**
   * Claim what's due and start sending it. Resolves once claimed, not once sent,
   * and never rejects. A call that lands mid-claim causes one more pass, so rows
   * enqueued just now are never left for the timer.
   */
  kick(): Promise<void> {
    if (this.stopping) return Promise.resolve();
    this.again = true;
    this.claiming ??= this.claimAll();
    return this.claiming;
  }

  /** Send everything due, and wait for every send this process has started. */
  async drain(): Promise<void> {
    await this.kick();
    while (this.inFlight.size) await Promise.all(this.inFlight);
  }

  /**
   * For shutdown: claim nothing more, hand back what hasn't been started, and
   * wait for the sends that have. Otherwise a restart would leave claimed alerts
   * waiting out their lease, and repeat ones that were sent but not yet recorded.
   */
  async stop(): Promise<void> {
    this.stopping = true;
    await this.claiming;
    while (this.inFlight.size) await Promise.all(this.inFlight);
  }

  /** Close off rows whose moment has passed. */
  async expire(): Promise<void> {
    await run("expire", this.db.from("push_deliveries").update({ status: "expired" })
      .eq("status", "pending").lt("expires_at", new Date().toISOString()));
  }

  private async claimAll(): Promise<void> {
    await null; // so kick() has stored this promise before the finally can clear it
    try {
      while (this.again && !this.stopping) {
        this.again = false;
        // Taken before the call, so the lease is never thought longer than it is.
        const leasedAt = performance.now();
        const rows = await run<Claimed[]>("claim", this.db.rpc("claim_push_deliveries", {
          p_limit: CLAIM_BATCH, p_lease_seconds: LEASE_SECONDS,
        }));
        if (!rows?.length) continue;
        const work: Promise<void> = this.dispatch(rows, leasedAt)
          .catch((err) => console.error("[push] dispatch:", message(err)))
          .finally(() => this.inFlight.delete(work));
        this.inFlight.add(work);
        if (rows.length === CLAIM_BATCH) this.again = true;
      }
    } catch (err) {
      console.error("[push]", message(err)); // the drain timer tries again
    } finally {
      // Here, not in kick(): it must happen in the same turn the loop exits, or a
      // kick landing in between would join a pass that is already over.
      this.claiming = null;
    }
  }

  private async endpointsFor(deviceIds: string[]): Promise<Endpoint[]> {
    // Checked at send time as well as when choosing recipients: a device can be
    // revoked while its delivery is waiting to be retried.
    return run<Endpoint[]>("fetch endpoints", this.db.from("push_subscriptions")
      .select("endpoint, p256dh, auth, device_id, member_devices!inner(revoked_at, members!inner(revoked_at))")
      .is("member_devices.revoked_at", null).is("member_devices.members.revoked_at", null)
      .in("device_id", deviceIds));
  }

  private async dispatch(rows: Claimed[], leasedAt: number): Promise<void> {
    let endpoints: Endpoint[];
    try {
      endpoints = await this.endpointsFor([...new Set(rows.map((r) => r.device_id))]);
    } catch (err) {
      // Nothing was sent, so hand the rows back rather than sit out the lease.
      const error = message(err);
      await Promise.all(rows.map((r) => this.retry(r, null, error, 0)));
      return;
    }
    const byDevice = new Map<string, Endpoint[]>();
    for (const e of endpoints) byDevice.set(e.device_id, [...(byDevice.get(e.device_id) ?? []), e]);
    await Promise.all(rows.map((row) =>
      this.deliver(row, byDevice.get(row.device_id) ?? [], leasedAt)
        .catch((err) => console.error(`[push] delivery ${row.id}:`, message(err)))));
  }

  private async deliver(row: Claimed, endpoints: Endpoint[], leasedAt: number): Promise<void> {
    const known = this.unrecorded.get(row.id);
    if (known) return this.recordSent(row.id, known);
    if (!endpoints.length) return this.fail(row, null, "no active subscription");

    // Normally one. A phone mid-way through swapping endpoints has two, and
    // there's no telling from here which of them still works.
    const outcomes = await Promise.all(endpoints.map((e) => this.sendOne(row, e, leasedAt)));

    const stamped = Promise.all(endpoints.map((e, i) => this.stampSubscription(e.endpoint, outcomes[i])));

    const sent = outcomes.find((o) => o.kind === "sent");
    if (sent) {
      await Promise.all([stamped, this.recordSent(row.id, {
        status: "sent", sent_at: new Date().toISOString(), last_status: sent.status, last_error: null,
      })]);
      return;
    }
    await stamped; // a dead endpoint has to be gone before we look for others below
    const retry = outcomes.find((o) => o.kind === "retry");
    if (retry) return this.retry(row, retry.status, retry.error, retry.retryAfterMs);
    if (outcomes.some((o) => o.kind === "late")) {
      if (!this.stopping) return; // comes back when the lease lapses
      return this.settle(row, { next_attempt_at: new Date().toISOString() });
    }

    const gone = outcomes.find((o) => o.kind === "gone");
    if (gone) {
      // The phone may have re-subscribed since the endpoints were read.
      const tried = new Set(endpoints.map((e) => e.endpoint));
      const now = await this.endpointsFor([row.device_id]);
      if (now.some((e) => !tried.has(e.endpoint))) return this.retry(row, gone.status, gone.error, 0);
      return this.fail(row, gone.status, gone.error);
    }
    const rejected = outcomes.find((o) => o.kind === "rejected");
    return this.fail(row, rejected?.status ?? null, rejected?.error ?? "not sent");
  }

  private async sendOne(row: Claimed, to: Endpoint, leasedAt: number): Promise<Outcome> {
    if (!isPushEndpoint(to.endpoint) || !isPushKey(to.p256dh, 65) || !isPushKey(to.auth, 16)) {
      return { kind: "rejected", status: null, error: "invalid stored subscription" };
    }
    const host = new URL(to.endpoint).host;
    let lane = this.lanes.get(host);
    if (!lane) this.lanes.set(host, (lane = makeLane(SENDS_PER_HOST)));

    return lane(async (): Promise<Outcome> => {
      if (this.stopping || performance.now() - leasedAt > START_WITHIN_MS) return { kind: "late" };
      return attempt(row, to);
    });
  }

  private async stampSubscription(endpoint: string, outcome: Outcome): Promise<void> {
    if (outcome.kind === "late") return;
    const table = () => this.db.from("push_subscriptions");
    const now = new Date().toISOString();
    try {
      if (outcome.kind === "gone") {
        await run("prune endpoint", table().delete().eq("endpoint", endpoint));
      } else if (outcome.kind === "sent") {
        // last_error stays: it explains last_failure_at, which the settings
        // dialog goes on showing as history once alerts work again.
        await run("stamp endpoint", table().update({ last_success_at: now }).eq("endpoint", endpoint));
      } else {
        await run("stamp endpoint", table().update({ last_failure_at: now, last_error: outcome.error }).eq("endpoint", endpoint));
      }
    } catch (err) {
      console.error("[push]", message(err)); // the delivery's own outcome still stands
    }
  }

  private async recordSent(id: number, patch: Record<string, unknown>): Promise<void> {
    for (let tries = 1; ; tries++) {
      try {
        await run("record sent", this.db.from("push_deliveries").update(patch).eq("id", id));
        this.unrecorded.delete(id);
        return;
      } catch (err) {
        if (tries >= 3) {
          this.unrecorded.set(id, patch);
          throw err;
        }
        await new Promise((r) => setTimeout(r, 250 * tries));
      }
    }
  }

  private async fail(row: Claimed, status: number | null, error: string): Promise<void> {
    console.error(`[push] ${row.kind} delivery ${row.id} failed: ${error}`);
    await this.settle(row, { status: "failed", last_status: status, last_error: error });
  }

  private async retry(row: Claimed, status: number | null, error: string, atLeastMs: number): Promise<void> {
    // A push service may ask for longer than the alert is good for. Go once more
    // just before it lapses, rather than let it expire without another try.
    const lastChance = Date.parse(row.expires_at) - Date.now() - LAST_TRY_MS;
    const backoff = backoffMs(row.attempts);
    const wait = Math.max(backoff, Math.min(atLeastMs, lastChance));
    await this.settle(row, {
      next_attempt_at: new Date(Date.now() + wait).toISOString(), last_status: status, last_error: error,
    });
  }

  // Only while this claim is still the current one: `attempts` moves with every
  // claim, so a slow loser can't overwrite what a later sender recorded.
  private async settle(row: Claimed, patch: Record<string, unknown>): Promise<void> {
    await run("record outcome", this.db.from("push_deliveries").update(patch)
      .eq("id", row.id).eq("attempts", row.attempts).eq("status", "pending"));
  }
}

/** "HTTP 429" or "ETIMEDOUT": plainProblem() in lib/push-client.ts reads these. */
function errorCode(err: unknown): string {
  const e = err as { statusCode?: number; code?: unknown };
  if (e.statusCode) return `HTTP ${e.statusCode}`;
  if (typeof e.code === "string") return e.code;
  // web-push's idle timeout and our own deadline are plain Errors with no code.
  return /time(d )?out/i.test(message(err)) ? "ETIMEDOUT" : message(err);
}

async function attempt(row: Claimed, to: Endpoint): Promise<Outcome> {
  const { title = "", body = "", url = "/", tag = "" } = row.payload ?? {};
  const ttl = Math.floor((Date.parse(row.expires_at) - Date.now()) / 1000);
  try {
    const res = await within(
      webpush.sendNotification(
        { endpoint: to.endpoint, keys: { p256dh: to.p256dh, auth: to.auth } },
        JSON.stringify({ title, body, url, tag }),
        {
          timeout: SOCKET_TIMEOUT_MS,
          // How long the service holds it for a phone that's off or out of range.
          TTL: Math.max(1, ttl),
          // "high" is what gets through a phone that is dozing.
          urgency: row.kind === "broadcast" ? "normal" : "high",
          ...(tag ? { topic: topicFor(tag) } : {}),
        },
      ),
      SEND_DEADLINE_MS,
      "send",
    );
    return { kind: "sent", status: res.statusCode };
  } catch (err) {
    const e = err as { statusCode?: number; headers?: Record<string, unknown>; body?: unknown };
    const status = e.statusCode ?? null;
    const error = errorCode(err);
    // The service's own words go to the log only. The settings dialog matches on
    // last_error, and "expired JWT" in a 403 would read there as an expired phone.
    if (typeof e.body === "string" && e.body.trim()) {
      console.error(`[push] ${new URL(to.endpoint).host} answered ${error}: ${e.body.trim().slice(0, 200)}`);
    }
    if (status === 404 || status === 410) return { kind: "gone", status, error };
    if (status && status !== 429 && status >= 400 && status < 500) return { kind: "rejected", status, error };
    return { kind: "retry", status, error, retryAfterMs: retryAfterMs(e.headers?.["retry-after"]) };
  }
}
