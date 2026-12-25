import type { SupabaseClient } from "@supabase/supabase-js";
import webpush from "web-push";
import type { Incident } from "../lib/types";
import type { AlertPrefs } from "../lib/alert-prefs";
import { toIncident } from "../lib/incident-row";
import { applianceUnits } from "../lib/units";
import { makeMutex } from "../lib/mutex";
import { friendlyType } from "./type-names";
import { PushQueue, message, run, within, type DeliveryRow } from "./push-queue";
import {
  groupKey, inQuietHours, incidentExpiry, isStale, matchable, matchingPage, maxAgeMin,
  newIncidentNote, unitsAddedNote, type MatchablePage,
} from "./push-rules";

// Decides which phones hear about a job. Two kinds of alert:
//
//  • New incident → every device whose area preferences match (by RFS LGA or
//    FRNSW station — see lib/alert-prefs.ts), once per device per job. Devices
//    that haven't narrowed anything have alert_all set and get everything.
//
//  • Unit added → devices following the job, when an appliance is paged to it
//    after they were first told, e.g. "CMEASCR1 was added to RINGWOOD RD". Area
//    preferences deliberately don't apply: a follow is per-incident, and the two
//    ways to acquire one both already answer the "is this mine?" question:
//
//      · the incident modal's Follow button — an explicit opt-in, usually to a
//        job outside your own patch that you want to watch;
//      · getting the new-incident alert above, having narrowed to areas. So the
//        units assigned after the first page land on the same phones without
//        anyone having to open the card. Unfollowing sticks: this happens once,
//        with the alert, and never re-adds.
//
//        `alertAll` devices are deliberately left out. They haven't told us what
//        their patch is, so following on their behalf would mean every appliance
//        on every job in NSW — a firehose, not a follow-up.
//
//    Additions naming only duty officers or ops (SHDO, SHOPS14) are dropped —
//    those capcodes are paged to nearly everything in a zone, so they'd turn
//    every followed job into a buzzing phone. See lib/units.ts.
//
// Whether a device has been told is a fact in push_deliveries, per device. It
// used to be inferred from incidents.pushed_at, which is per page: a job's first
// copy often arrives with no LGA, matched nobody, and still got stamped — so the
// full copy a second later was "already known" and the people whose area it was
// in heard nothing. Now every upsert re-asks the question for the WHOLE job, and
// pushed_at means only "this page has been through here", which is what tells a
// newly added unit from one the followers already know about.
//
// This file only writes ledger rows; push-queue.ts sends them, in the background,
// so a slow push service never holds up the next job.
//
// No-op unless the VAPID env vars are set, so the feeder runs fine without it.

let configured = false;

function configure(): boolean {
  if (configured) return true;
  const publicKey = process.env.VAPID_PUBLIC_KEY;
  const privateKey = process.env.VAPID_PRIVATE_KEY;
  if (!publicKey || !privateKey) return false;
  // mailto: or https: contact, per the Web Push spec.
  const subject = process.env.VAPID_SUBJECT || "mailto:admin@example.com";
  webpush.setVapidDetails(subject, publicKey, privateKey);
  configured = true;
  // Printed once, so a glance at the log says which behaviour is running.
  console.log(
    `[push] enabled — per-device ledger, area filtering on, auto-follow on (${followTtlDays()}d), ` +
      `ignoring pages older than ${maxAgeMin()} min`,
  );
  return true;
}

/** A page to evaluate. Naming its incident saves looking it up: ~200ms a callout. */
export type PageRef = string | { id: string; incident_no: string };

interface PushState {
  queue: PushQueue;
  serialize: ReturnType<typeof makeMutex>;
  /** Pages waiting for the next evaluation, including any whose last one failed. */
  waiting: Map<string, string | null>; // row id → incident number, null = unknown
  scheduled: Promise<void> | null;
  ready: Promise<unknown>;
  stop: (() => void) | null;
}

// One per database client, so everything in a process shares a queue and a lock.
const states = new WeakMap<SupabaseClient, PushState>();

function stateFor(db: SupabaseClient): PushState {
  let state = states.get(db);
  if (!state) {
    state = {
      queue: new PushQueue(db), serialize: makeMutex(), waiting: new Map(),
      scheduled: null, ready: Promise.resolve(), stop: null,
    };
    states.set(db, state);
  }
  return state;
}

/**
 * Alert whoever should hear about these pages' jobs. Call it with every batch of
 * upserted rows, new or not. Resolves once the alerts are safely in the ledger
 * and their sends are under way — not when they arrive. Never rejects: a failed
 * evaluation is kept and tried again with the next batch or timer tick.
 *
 * Evaluations run one at a time, because "which units are new?" is read and then
 * written; calls that arrive while one is running share the next.
 */
export function pushPending(db: SupabaseClient, pages: PageRef[]): Promise<void> {
  if (!pages.length || !configure()) return Promise.resolve();
  const state = stateFor(db);
  for (const p of pages) {
    if (typeof p === "string") state.waiting.set(p, state.waiting.get(p) ?? null);
    else state.waiting.set(p.id, p.incident_no?.trim() || null);
  }
  return evaluateWaiting(db, state);
}

function evaluateWaiting(db: SupabaseClient, state: PushState): Promise<void> {
  state.scheduled ??= state.serialize(async () => {
    await state.ready; // the ledger seed, when the feeder has just started
    state.scheduled = null;
    const batch = new Map(state.waiting);
    state.waiting.clear();
    try {
      await evaluate(db, state.queue, batch);
    } catch (err) {
      console.error("[push] evaluate:", message(err));
      for (const [id, no] of batch) if (!state.waiting.has(id)) state.waiting.set(id, no);
    }
  });
  return state.scheduled;
}

/** Wait until everything due has been attempted. For scripts and tests. */
export async function flushPushes(db: SupabaseClient): Promise<void> {
  await stateFor(db).queue.drain();
}

interface Device {
  id: string;
  prefs: AlertPrefs;
  quiet: boolean;
  endpoints: string[];
}

interface SubscriptionRow {
  endpoint: string;
  device_id: string;
  created_at: string;
  prefs_set_at: string | null;
  alert_all: boolean;
  lgas: string[] | null;
  stations: string[] | null;
  quiet_start: number | null;
  quiet_end: number | null;
}

// Supabase answers at most 1000 rows at a time and says nothing about the rest.
// A truncated ledger would read as "not told yet", so everything here pages.
const PAGE = 1000;

async function all<T>(
  what: string,
  page: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const rows = (await run<T[] | null>(what, page(from, from + PAGE - 1))) ?? [];
    out.push(...rows);
    if (rows.length < PAGE) return out;
  }
}

function chunks<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function activeDevices(db: SupabaseClient): Promise<Device[]> {
  const rows = await all<SubscriptionRow>("fetch subscriptions", (from, to) =>
    db.from("push_subscriptions")
      .select("endpoint, device_id, created_at, prefs_set_at, alert_all, lgas, stations, quiet_start, quiet_end, member_devices!inner(revoked_at, members!inner(revoked_at))")
      .is("member_devices.revoked_at", null).is("member_devices.members.revoked_at", null)
      .order("endpoint").range(from, to));

  const byDevice = new Map<string, SubscriptionRow[]>();
  for (const r of rows) byDevice.set(r.device_id, [...(byDevice.get(r.device_id) ?? []), r]);

  return [...byDevice].map(([id, subs]) => {
    // While a phone is swapping endpoints it briefly has two rows, and the new
    // one may still be on defaults. The last one its owner chose on speaks for it.
    const s = subs.reduce((a, b) =>
      (b.prefs_set_at ?? "") > (a.prefs_set_at ?? "") ||
      ((b.prefs_set_at ?? "") === (a.prefs_set_at ?? "") && b.created_at > a.created_at) ? b : a);
    return {
      id,
      prefs: { alertAll: s.alert_all, lgas: s.lgas ?? [], stations: s.stations ?? [], fireDigest: false },
      quiet: inQuietHours(s.quiet_start, s.quiet_end),
      endpoints: subs.map((x) => x.endpoint),
    };
  });
}

interface JobPage extends MatchablePage {
  pushed: boolean;
}

const INCIDENT_COLUMNS =
  "id, incident_no, type, unit, location, coords, received_at, fields, raw, stopped_at, pushed_at, primary_fbi, secondary_fbi, fbi_station, fbi_distance_km, fbi_observed_at, fbi_observation";

/** Every stored page of every job the batch touches, oldest first, by group key. */
async function loadJobs(db: SupabaseClient, batch: Map<string, string | null>): Promise<Map<string, JobPage[]>> {
  const rows = new Map<string, Record<string, unknown>>();
  const fetchBy = async (column: "id" | "incident_no", values: string[]) => {
    const parts = await Promise.all(chunks(values, 50).map((part) =>
      all<Record<string, unknown>>("fetch job", (from, to) =>
        db.from("incidents").select(INCIDENT_COLUMNS).in(column, part)
          .order("received_at").order("id").range(from, to))));
    for (const r of parts.flat()) rows.set(r.id as string, r);
  };

  const numbers = new Set([...batch.values()].filter((n): n is string => !!n));
  const unknown = [...batch].filter(([, no]) => !no).map(([id]) => id);
  if (unknown.length) {
    await fetchBy("id", unknown);
    for (const r of rows.values()) if (r.incident_no) numbers.add(r.incident_no as string);
  }
  if (numbers.size) await fetchBy("incident_no", [...numbers]);

  const jobs = new Map<string, JobPage[]>();
  for (const r of rows.values()) {
    const inc = toIncident(r);
    const key = groupKey(inc);
    jobs.set(key, [...(jobs.get(key) ?? []), { ...matchable(inc), pushed: r.pushed_at != null }]);
  }
  for (const pages of jobs.values()) {
    pages.sort((a, b) => Date.parse(a.inc.receivedAt) - Date.parse(b.inc.receivedAt) || (a.inc.id < b.inc.id ? -1 : 1));
  }
  return jobs;
}

// An unknown code is looked up with an AI call that has no timeout of its own.
// It's decoration, so a callout waits for it only briefly.
const TYPE_NAME_MS = 1_500;

async function typeName(type: string): Promise<string> {
  const name = await within(friendlyType(type), TYPE_NAME_MS, "type name").catch(() => type ?? "");
  return name.toUpperCase();
}

const told = (deviceId: string, key: string) => `${deviceId} ${key}`;

async function evaluate(db: SupabaseClient, queue: PushQueue, batch: Map<string, string | null>): Promise<void> {
  const jobs = await loadJobs(db, batch);
  const unstamped = [...jobs.values()].flat().filter((p) => !p.pushed).map((p) => p.inc.id);

  // Backfilled history is stamped like anything else, but rings nobody.
  const live = [...jobs].filter(([, pages]) => pages.some((p) => !isStale(p.inc)));
  const stale = jobs.size - live.length;
  let newCount = 0, updateCount = 0, quietCount = 0, followCount = 0, unmatched = 0;

  if (live.length) {
    const keys = live.map(([key]) => key);
    const types = [...new Set(live.flatMap(([, pages]) => pages.map((p) => p.inc.type)))];
    const [names, devices, ledger, follows] = await Promise.all([
      Promise.all(types.map(async (t) => [t, await typeName(t)] as const)).then((n) => new Map(n)),
      activeDevices(db),
      Promise.all(chunks(keys, 50).map((part) =>
        all<{ device_id: string; group_key: string; kind: string; payload: { rows?: string[] } | null }>(
          "fetch ledger", (from, to) =>
            db.from("push_deliveries").select("id, device_id, group_key, kind, payload")
              .in("group_key", part).in("kind", ["new", "update"]).order("id").range(from, to)))).then((p) => p.flat()),
      Promise.all(chunks(keys, 50).map((part) =>
        all<{ incident_no: string; endpoint: string }>("fetch follows", (from, to) =>
          db.from("incident_subscriptions").select("incident_no, endpoint")
            .in("incident_no", part).order("incident_no").order("endpoint").range(from, to)))).then((p) => p.flat()),
    ]);

    const hasNew = new Set<string>(); // device+job: told about the job
    const covered = new Map<string, Set<string>>(); // device+job: the pages it was told about
    for (const d of ledger) {
      const k = told(d.device_id, d.group_key);
      if (d.kind === "new") hasNew.add(k);
      const seen = covered.get(k) ?? new Set<string>();
      for (const id of d.payload?.rows ?? []) seen.add(id);
      covered.set(k, seen);
    }
    const following = new Set(follows.map((f) => told(f.endpoint, f.incident_no)));

    const deliveries: DeliveryRow[] = [];
    const newFollows: Array<{ incident_no: string; endpoint: string }> = [];

    for (const [key, pages] of live) {
      const incs = pages.map((p) => p.inc);
      const incidentNo = incs[0].incidentNo?.trim() ?? "";
      const expires_at = incidentExpiry(incs);
      const added = pages.filter((p) => !p.pushed && !isStale(p.inc)).map((p) => p.inc);
      // The page that speaks for the job: the first with a type worth reading.
      const lead = incs.find((i) => i.type?.trim()) ?? incs[0];
      const nameOf = (inc: Incident) => names.get(inc.type?.trim() ? inc.type : lead.type) ?? "";
      let anyone = false;

      for (const device of devices) {
        const k = told(device.id, key);
        const common = {
          device_id: device.id, group_key: key, expires_at,
          status: device.quiet ? ("suppressed" as const) : ("pending" as const),
        };

        const match = hasNew.has(k) ? undefined : matchingPage(device.prefs, pages);
        anyone ||= hasNew.has(k) || !!match;
        if (match) {
          newCount++;
          if (device.quiet) quietCount++;
          deliveries.push({
            ...common, kind: "new", dedupe_key: `new:${key}`,
            payload: { ...newIncidentNote(nameOf(match), match, incs), rows: incs.map((i) => i.id) },
          });
          if (incidentNo && !device.prefs.alertAll) {
            for (const endpoint of device.endpoints) newFollows.push({ incident_no: incidentNo, endpoint });
          }
          continue; // never both for one batch
        }

        if (!added.length || !device.endpoints.some((e) => following.has(told(e, incidentNo)))) continue;
        // Pages this device has already been told about can still be unstamped, if
        // the process died between the ledger write and the stamp.
        const fresh = added.filter((i) => !covered.get(k)?.has(i.id));
        const units = [...new Set(applianceUnits(fresh.map((i) => i.unit)))];
        if (!units.length) continue;
        updateCount++;
        if (device.quiet) quietCount++;
        const ids = fresh.map((i) => i.id).sort();
        deliveries.push({
          ...common, kind: "update", dedupe_key: `update:${key}:${ids.join(",")}`,
          payload: { ...unitsAddedNote(nameOf(lead), units, lead, incs), rows: ids },
        });
      }
      if (!anyone) unmatched++;
    }

    followCount = newFollows.length;
    if (deliveries.length) {
      // Only the ledger write may fail this evaluation: autoFollow logs its own
      // trouble, since a lost follow costs later unit pages, not the callout.
      try {
        await Promise.all([queue.enqueue(deliveries), autoFollow(db, newFollows)]);
      } finally {
        // Now, not at the next timer tick — and even if some rows were refused.
        void queue.kick();
      }
    }
  }

  // Last: if anything above threw, these pages are still owed an evaluation.
  await Promise.all(chunks(unstamped, 100).map((ids) =>
    run("mark pushed", db.from("incidents").update({ pushed_at: new Date().toISOString() }).in("id", ids))));

  if (unstamped.length || newCount || updateCount) {
    console.log(
      `[push] ${jobs.size} job(s): ${newCount} new alert(s), ${updateCount} update(s)` +
        (followCount ? `, ${followCount} auto-follow(s)` : "") +
        (quietCount ? `, ${quietCount} held by quiet hours` : "") +
        (unmatched ? `, ${unmatched} outside everyone's areas so far` : "") +
        (stale ? `, ${stale} too old to notify` : ""),
    );
  }
}

/**
 * Sign the devices a new-incident alert is going to up to the job's later pages.
 * Idempotent. If the batch is refused — one endpoint deleted a moment ago breaks
 * the foreign key for all of them — each is tried alone.
 */
async function autoFollow(
  db: SupabaseClient, rows: Array<{ incident_no: string; endpoint: string }>,
): Promise<void> {
  if (!rows.length) return;
  const save = (part: typeof rows) => run("auto-follow",
    db.from("incident_subscriptions").upsert(part, { onConflict: "incident_no,endpoint", ignoreDuplicates: true }));
  try {
    await save(rows);
  } catch {
    for (const row of rows) await save([row]).catch((err) => console.error("[push]", message(err)));
  }
}

// ── Background delivery ─────────────────────────────────────────────────────

const TICK_MS = 5_000;
const RECOVER_EVERY_MS = 15_000;
const TIDY_EVERY_MS = 60 * 60_000;
const SEED_WAIT_MS = 10_000;

// Follows are roughly devices × incidents, and dead almost immediately: a job
// stops receiving units within hours. The ledger grows the same way, and only
// needs to outlive the window in which a job can still ring.
const DEFAULT_FOLLOW_TTL_DAYS = 7;
const LEDGER_TTL_DAYS = 30;

function followTtlDays(): number {
  const raw = Number(process.env.PUSH_FOLLOW_TTL_DAYS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_FOLLOW_TTL_DAYS;
}

async function tidy(db: SupabaseClient): Promise<void> {
  const before = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  await run("sweep follows", db.from("incident_subscriptions").delete().lt("created_at", before(followTtlDays())));
  await run("sweep ledger", db.from("push_deliveries").delete().lt("created_at", before(LEDGER_TTL_DAYS)));
}

/**
 * Start the feeder's background delivery: seed the ledger from what the previous
 * version already sent, send anything a crash left behind, then keep retrying
 * and recovering on a timer. Returns a function that stops it.
 *
 * Does nothing without VAPID keys, and once per client however often it's called.
 * The timer is unref'd, so it never keeps a script or a test alive by itself.
 */
export function startPushDelivery(db: SupabaseClient): () => void {
  if (!configure()) return () => {};
  const state = stateFor(db);
  if (state.stop) return state.stop;

  let seeded = false;
  let caughtUp = false;
  let lastRecovery = 0;
  let lastTidy = 0;
  let ticking = false;

  const seed = async () => {
    await run("seed ledger", db.rpc("seed_push_deliveries"));
    seeded = true;
  };

  const recover = async () => {
    const since = new Date(Date.now() - maxAgeMin() * 60_000).toISOString();
    // The first pass takes every recent page, stamped or not: a crash between
    // storing a fuller copy and evaluating it leaves no trace in pushed_at.
    const rows = await all<{ id: string; incident_no: string }>("fetch recent", (from, to) => {
      const q = db.from("incidents").select("id, incident_no").gte("received_at", since);
      return (caughtUp ? q.is("pushed_at", null) : q).order("id").range(from, to);
    });
    if (rows.length) await pushPending(db, rows);
    caughtUp = true;
  };

  const step = async (what: () => Promise<unknown>) => {
    try {
      await what();
    } catch (err) {
      console.error("[push]", message(err));
    }
  };

  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await step(() => state.queue.kick());
      await state.ready;
      if (!seeded) await step(seed);
      if (Date.now() - lastRecovery >= RECOVER_EVERY_MS) {
        lastRecovery = Date.now();
        await step(recover);
        await step(() => state.queue.expire());
      }
      if (state.waiting.size) await evaluateWaiting(db, state);
      if (Date.now() - lastTidy >= TIDY_EVERY_MS) {
        lastTidy = Date.now();
        await step(() => tidy(db));
      }
    } finally {
      ticking = false;
    }
  };

  // Evaluations wait for the seed, so the switch-over doesn't re-alert the last
  // half hour — but not for long: a repeated alert beats a missed one.
  state.ready = within(seed(), SEED_WAIT_MS, "seed ledger")
    .catch((err) => console.error("[push]", message(err)));
  const timer = setInterval(() => void tick(), TICK_MS);
  timer.unref();
  void tick();

  state.stop = () => {
    clearInterval(timer);
    state.stop = null;
  };
  return state.stop;
}

/** Stop delivering for good, leaving nothing half done. For shutdown. */
export async function stopPushDelivery(db: SupabaseClient): Promise<void> {
  const state = states.get(db);
  state?.stop?.();
  await state?.queue.stop();
}

// ── Broadcast ───────────────────────────────────────────────────────────────

/** A statewide notice, independent of any incident. */
export interface BroadcastNote {
  title: string;
  body: string;
  /** Collapses successive sends of the same kind — a daily notice replaces yesterday's. */
  tag: string;
  /** Which edition this is. A device gets each (tag, issue) once, however often it's sent. */
  issue: string;
  /** Where tapping it lands; defaults to the board root. */
  url?: string;
}

const BROADCAST_TTL_MS = 6 * 60 * 60_000;

/**
 * Send one notification to every enrolled device that opted in to the digest,
 * whatever its areas, and wait for it to land. Returns how many devices the push
 * services accepted it for, counting earlier runs of the same issue.
 *
 * Runs in the daily script, alongside the feeder and on the same queue: either
 * may send any given row, and a row still being retried after `waitMs` is left
 * for the feeder to finish. Throws if the notice couldn't be queued at all, so
 * the caller doesn't record it as done. Returns 0 without VAPID keys.
 */
export async function broadcast(
  db: SupabaseClient, note: BroadcastNote, { waitMs = 90_000, pollMs = 2_000 } = {},
): Promise<number> {
  if (!configure()) {
    console.warn("[push] VAPID not set — broadcast skipped");
    return 0;
  }
  const { queue } = stateFor(db);
  const group_key = `broadcast:${note.tag}`;
  const dedupe_key = `${group_key}:${note.issue}`;

  const subs = await all<{ device_id: string }>("fetch digest subscribers", (from, to) =>
    db.from("push_subscriptions")
      .select("endpoint, device_id, member_devices!inner(revoked_at, members!inner(revoked_at))")
      .is("member_devices.revoked_at", null).is("member_devices.members.revoked_at", null)
      // Opt-in: only devices that asked for the daily digest, never everyone.
      .eq("fire_digest", true).order("endpoint").range(from, to));

  const expires_at = new Date(Date.now() + BROADCAST_TTL_MS).toISOString();
  await queue.enqueue([...new Set(subs.map((s) => s.device_id))].map((device_id) => ({
    device_id, group_key, kind: "broadcast", dedupe_key, expires_at,
    payload: { title: note.title, body: note.body, url: note.url || process.env.BOARD_URL || "/", tag: note.tag },
  })));

  const deadline = Date.now() + waitMs;
  for (;;) {
    await queue.drain();
    const rows = await all<{ status: string }>("read broadcast", (from, to) =>
      db.from("push_deliveries").select("id, status").eq("dedupe_key", dedupe_key).order("id").range(from, to));
    const pending = rows.filter((r) => r.status === "pending").length;
    if (!pending || Date.now() >= deadline) {
      if (pending) console.warn(`[push] broadcast: ${pending} device(s) still being retried — left to the feeder`);
      return rows.filter((r) => r.status === "sent").length;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }
}
