import type { SupabaseClient } from "@supabase/supabase-js";
import { loadPushCounts } from "../lib/health-push";
import { FEEDER_SOURCE, pushProblem, sourceHealth, type HealthRow, type Problem } from "../lib/health-status";

// Tells admins' own phones when something that normally works has been broken for
// a long time. It cannot report the feeder itself being down, and a warning that
// push is broken travels by push: both are best seen on the admin page.

const MIN = 60_000;
const HOUR = 60 * MIN;
export const CHECK_MS = 5 * MIN;
/** Let every source have a fair go after a restart. */
export const MIN_UPTIME_MS = 30 * MIN;
/** Well past a Telegram backoff (settles at 30 min) or a site's maintenance. */
export const OUTAGE_MS = 2 * HOUR;
/** Broken for a week is known about; stop saying it. Also "normally working". */
export const GIVE_UP_MS = 7 * 24 * HOUR;
const PUSH_WINDOW_MS = HOUR;
const REPEAT_MS = 24 * HOUR;
const TTL_MS = 6 * HOUR;

const sydneyDay = (ms: number) =>
  new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney" }).format(ms);

export function makeOutageWatcher(deps: { db: SupabaseClient; rows: () => HealthRow[]; now: () => number }) {
  const { db, rows, now } = deps;
  let last = new Set<string>();

  async function findProblems(): Promise<Problem[]> {
    const all = rows();
    const feeder = all.find((r) => r.source === FEEDER_SOURCE);
    const startedAt = Date.parse(feeder?.detail.startedAt ?? "");
    if (!(now() - startedAt >= MIN_UPTIME_MS)) return [];

    const found = all.filter((r) => r !== feeder)
      .map((r) => sourceHealth(r, feeder, now()))
      // failingForMs is null for a source that has never worked.
      .filter((s) => s.status === "failing" && s.failingForMs !== null &&
        s.failingForMs >= OUTAGE_MS && s.failingForMs < GIVE_UP_MS)
      .map((s): Problem => ({ key: s.source, title: `${s.label} is failing`, detail: s.reason }));
    const push = pushProblem(await loadPushCounts(db, now(), PUSH_WINDOW_MS));
    return push ? [...found, push] : found;
  }

  async function adminDevices(): Promise<string[]> {
    const devices = await db.from("member_devices").select("id,member_id").eq("is_admin", true).is("revoked_at", null);
    if (devices.error) throw new Error(devices.error.message);
    const list = devices.data as { id: string; member_id: string }[];
    if (!list.length) return [];
    const [members, subs] = await Promise.all([
      db.from("members").select("id").in("id", list.map((d) => d.member_id)).is("revoked_at", null),
      db.from("push_subscriptions").select("device_id").in("device_id", list.map((d) => d.id)),
    ]);
    if (members.error || subs.error) throw new Error((members.error ?? subs.error)!.message);
    const live = new Set((members.data as { id: string }[]).map((m) => m.id));
    const subscribed = new Set((subs.data as { device_id: string }[]).map((s) => s.device_id));
    return list.filter((d) => live.has(d.member_id) && subscribed.has(d.id)).map((d) => d.id);
  }

  async function warn(problem: Problem): Promise<void> {
    const tag = `health-${problem.key}`;
    const group_key = `broadcast:${tag}`; // as broadcast() in push.ts files them
    // The dated key alone would let one overnight outage buzz again just after
    // midnight, so also require a full day since the last warning.
    const recent = await db.from("push_deliveries").select("id").eq("group_key", group_key)
      .gte("created_at", new Date(now() - REPEAT_MS).toISOString()).limit(1);
    if (recent.error) throw new Error(recent.error.message);
    if (recent.data.length) return;
    const devices = await adminDevices();
    if (!devices.length) return;

    const url = `${(process.env.BOARD_URL ?? "").replace(/\/$/, "")}/admin`;
    const { error } = await db.from("push_deliveries").upsert(
      devices.map((device_id) => ({
        device_id,
        group_key,
        kind: "broadcast",
        dedupe_key: `${group_key}:${sydneyDay(now())}`,
        status: "pending",
        payload: { title: problem.title, body: problem.detail, url, tag },
        expires_at: new Date(now() + TTL_MS).toISOString(),
      })),
      { onConflict: "device_id,dedupe_key", ignoreDuplicates: true },
    ).select("id");
    if (error) throw new Error(error.message);
    console.warn(`[health] warned ${devices.length} admin device(s): ${problem.title}`);
  }

  async function check(): Promise<void> {
    try {
      const problems = await findProblems();
      // Two looks in a row, so a passing blip never reaches a phone.
      const confirmed = problems.filter((p) => last.has(p.key));
      last = new Set(problems.map((p) => p.key));
      for (const p of confirmed) await warn(p);
    } catch (err) {
      console.error("[health] outage check:", err instanceof Error ? err.message : err);
    }
  }

  return { check };
}
