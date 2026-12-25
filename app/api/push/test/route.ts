import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { pushDevice, pushFailure } from "@/lib/push-auth";

export const dynamic = "force-dynamic";

const LIMIT = 5;
const WINDOW_SECONDS = 10 * 60;
const EXPIRES_MS = 5 * 60_000;

/**
 * Queue a test alert for this device. Nothing is sent from here: the feeder
 * drains the queue, so the test exercises the same path a real callout takes.
 */
export async function POST(req: Request) {
  const deviceId = await pushDevice(req);
  if (typeof deviceId !== "string") return deviceId;

  const { data: subs, error: subError } = await supabase.from("push_subscriptions")
    .select("endpoint").eq("device_id", deviceId).limit(1);
  if (subError) return pushFailure(subError);
  if (!subs?.length) {
    return NextResponse.json({ error: "Alerts aren't on for this device. Turn them on first." }, { status: 409 });
  }

  const { data: allowed, error: limitError } = await supabase.rpc("check_rate_limit", {
    p_key: `push-test:${deviceId}`, p_limit: LIMIT, p_window_seconds: WINDOW_SECONDS,
  });
  if (limitError) return pushFailure(limitError);
  if (!allowed) {
    return NextResponse.json({ error: "That's a lot of tests. Try again in 10 minutes." },
      { status: 429, headers: { "Retry-After": String(WINDOW_SECONDS) } });
  }

  const key = `test:${randomUUID()}`;
  const { data, error } = await supabase.from("push_deliveries").insert({
    device_id: deviceId, group_key: key, kind: "test", dedupe_key: key,
    // The tag comes back from the service worker when the phone shows it, which
    // is how the settings dialog knows this one arrived.
    payload: { title: "Test alert", body: "Alerts are working on this device.", url: "/", tag: key },
    expires_at: new Date(Date.now() + EXPIRES_MS).toISOString(),
  }).select("id").single();
  if (error) return pushFailure(error);
  return NextResponse.json({ id: data.id, tag: key }, { status: 201 });
}
