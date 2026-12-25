import type { SupabaseClient } from "@supabase/supabase-js";
import type { PushCounts } from "./health-status";

/** PostgREST's default page. The median of the newest 1000 is plenty. */
const LATENCY_SAMPLE = 1000;

/**
 * Push delivery counts for rows created in the last `windowMs`.
 *
 * Counted in the database, over the created_at index; only the latency sample
 * brings rows back. `attempts > 0` leaves out seed_push_deliveries() rows, which
 * say "sent" but were never sent by us and are stamped with an earlier sent_at.
 */
export async function loadPushCounts(db: SupabaseClient, now: number, windowMs: number): Promise<PushCounts> {
  const since = new Date(now - windowMs).toISOString();
  const at = new Date(now).toISOString();
  const count = () => db.from("push_deliveries").select("id", { count: "exact", head: true }).gte("created_at", since);

  const [sent, failed, expired, pending, latency] = await Promise.all([
    count().eq("status", "sent").gt("attempts", 0),
    count().eq("status", "failed"),
    // Includes rows still marked pending past their time: with no sender running,
    // nobody is left to mark them expired.
    count().in("status", ["expired", "pending"]).lte("expires_at", at),
    db.from("push_deliveries").select("created_at", { count: "exact" })
      .eq("status", "pending").gt("expires_at", at).order("created_at").limit(1),
    db.from("push_deliveries").select("created_at,sent_at").gte("created_at", since)
      .eq("status", "sent").in("kind", ["new", "update"]).gt("attempts", 0)
      .order("created_at", { ascending: false }).limit(LATENCY_SAMPLE),
  ]);
  for (const r of [sent, failed, expired, pending, latency]) if (r.error) throw new Error(r.error.message);

  const waits = ((latency.data ?? []) as { created_at: string; sent_at: string | null }[])
    .filter((r) => r.sent_at)
    .map((r) => (Date.parse(r.sent_at!) - Date.parse(r.created_at)) / 1000)
    .sort((a, b) => a - b);
  const mid = waits.length >> 1;
  const median = !waits.length ? null : waits.length % 2 ? waits[mid] : (waits[mid - 1] + waits[mid]) / 2;
  const oldest = (pending.data as { created_at: string }[] | null)?.[0]?.created_at;

  return {
    sent: sent.count ?? 0,
    failed: failed.count ?? 0,
    expired: expired.count ?? 0,
    pending: pending.count ?? 0,
    oldestPendingSeconds: oldest ? Math.max(0, Math.round((now - Date.parse(oldest)) / 1000)) : null,
    medianLatencySeconds: median === null ? null : Math.round(median * 10) / 10,
  };
}
