import { NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadPushCounts } from "./health-push";
import { buildReport, type HealthReport, type HealthRow } from "./health-status";

/** The device id of an admin, or the response that turns the caller away. */
export type AdminGate = (req: Request) => Promise<string | NextResponse>;

export interface HealthResponse extends HealthReport {
  push: {
    sent24h: number;
    failed24h: number;
    expired24h: number;
    pending: number;
    oldestPendingSeconds: number | null;
    medianLatencySeconds: number | null;
  };
}

const DAY_MS = 24 * 60 * 60_000;
const headers = { "Cache-Control": "no-store" };

export function makeHealthHandler(requireAdmin: AdminGate, db: SupabaseClient) {
  return async function GET(req: Request): Promise<Response> {
    try {
      const who = await requireAdmin(req);
      // Only a device id opens this. Anything unexpected is a refusal.
      if (typeof who !== "string" || !who)
        return who instanceof Response ? who : NextResponse.json({ error: "Forbidden" }, { status: 403, headers });

      const now = Date.now();
      const [rows, counts] = await Promise.all([
        db.from("feeder_health").select("source,last_ok_at,last_message_at,last_error,last_error_at,detail,updated_at"),
        loadPushCounts(db, now, DAY_MS),
      ]);
      if (rows.error) throw new Error(rows.error.message);
      const { sent, failed, expired, ...rest } = counts;
      const body: HealthResponse = {
        ...buildReport((rows.data ?? []) as HealthRow[], counts, now),
        push: { sent24h: sent, failed24h: failed, expired24h: expired, ...rest },
      };
      return NextResponse.json(body, { headers });
    } catch (error) {
      console.error("[health]", error instanceof Error ? error.message : error);
      return NextResponse.json({ error: "Unable to load health" }, { status: 503, headers });
    }
  };
}
