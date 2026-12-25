import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { pushDevice, pushFailure } from "@/lib/push-auth";

export const dynamic = "force-dynamic";

/** What has really been happening to this device's alerts. */
export async function GET(req: Request) {
  const deviceId = await pushDevice(req);
  if (typeof deviceId !== "string") return deviceId;
  const [subs, deliveries] = await Promise.all([
    supabase.from("push_subscriptions")
      .select("last_success_at, last_failure_at, last_error")
      .eq("device_id", deviceId).order("created_at", { ascending: false }).limit(1),
    supabase.from("push_deliveries")
      .select("id, kind, payload, status, last_error, created_at, sent_at")
      .eq("device_id", deviceId)
      // seed_push_deliveries() writes payload-less rows for jobs the previous
      // feeder handled; they have no title and would fill the whole list.
      .not("payload->>title", "is", null)
      .order("created_at", { ascending: false }).limit(10),
  ]);
  if (subs.error) return pushFailure(subs.error);
  if (deliveries.error) return pushFailure(deliveries.error);
  const sub = subs.data?.[0];
  return NextResponse.json({
    lastSuccessAt: sub?.last_success_at ?? null,
    lastFailureAt: sub?.last_failure_at ?? null,
    lastError: sub?.last_error ?? null,
    recent: (deliveries.data ?? []).map((d) => ({
      id: d.id, kind: d.kind, title: String((d.payload as { title?: unknown } | null)?.title ?? ""),
      status: d.status, lastError: d.last_error ?? null, createdAt: d.created_at, sentAt: d.sent_at,
    })),
  });
}
