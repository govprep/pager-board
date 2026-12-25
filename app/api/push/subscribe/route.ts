import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { validPrefsBody } from "@/lib/alert-prefs";
import { PREFS_COLUMNS, prefsColumns, prefsReply, pushBody, pushDevice, pushFailure, requireOwnedSubscription } from "@/lib/push-auth";
import { isPushEndpoint, isPushKey } from "@/lib/push-validation";

export const dynamic = "force-dynamic";

/**
 * Body: the browser's PushSubscription JSON, plus optional hints:
 *   known  the client registered this very endpoint before. If we no longer hold
 *          it, the feeder pruned it because the push service called it dead, so
 *          saving it again would only fail again → 410, client gets a new one.
 *   renew  sent by the service worker, which can't know whether alerts were
 *          turned off → 410 unless this device still has a registration.
 *   prefs  the client's copy of its last saved preferences, used only when we
 *          hold none. Pruning a dead endpoint deletes its preferences with it.
 * Answers with the preferences now stored and whether they were ever `chosen`.
 */
export async function POST(req: Request) {
  const deviceId = await pushDevice(req);
  if (typeof deviceId !== "string") return deviceId;
  const body = await pushBody(req);
  if (!body) return NextResponse.json({ error: "Invalid JSON object" }, { status: 400 });
  const { endpoint } = body;
  const keys = body.keys as Record<string, unknown> | null;
  if (!isPushEndpoint(endpoint) || !isPushKey(keys?.p256dh, 65) || !isPushKey(keys?.auth, 16)) {
    return NextResponse.json({ error: "Invalid push subscription" }, { status: 422 });
  }

  // Ownership comes from the verified session, never a client-supplied deviceKey.
  const { data: device, error: deviceError } = await supabase.from("member_devices")
    .select("token_hash, device_token").eq("id", deviceId).is("revoked_at", null).maybeSingle();
  if (deviceError) return pushFailure(deviceError);
  if (!device) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  // The same value either way; the plaintext column is on its way out.
  const deviceKey = device.token_hash ??
    (device.device_token ? createHash("sha256").update(device.device_token).digest("hex") : null);

  const { data: existing, error: existingError } = await supabase.from("push_subscriptions")
    .select("device_id").eq("endpoint", endpoint).maybeSingle();
  if (existingError) return pushFailure(existingError);
  if (existing && existing.device_id !== deviceId) {
    return NextResponse.json({ error: "Subscription unavailable" }, { status: 409 });
  }
  if (!existing && body.known === true) {
    return NextResponse.json({ error: "Subscription expired. Please retry." }, { status: 410 });
  }
  if (body.renew === true) {
    const { data: held, error: heldError } = await supabase.from("push_subscriptions")
      .select("endpoint").eq("device_id", deviceId).limit(1);
    if (heldError) return pushFailure(heldError);
    if (!held?.length) return NextResponse.json({ error: "Alerts are off for this device" }, { status: 410 });
  }
  const connection = { p256dh: keys.p256dh, auth: keys.auth, device_key: deviceKey };
  // A separate insert makes a simultaneous claim fail on the endpoint's unique
  // key. An upsert could overwrite another device after the ownership check.
  const { data: saved, error } = existing
    ? await supabase.from("push_subscriptions").update(connection)
      .eq("endpoint", endpoint).eq("device_id", deviceId).select("endpoint")
    : await supabase.from("push_subscriptions").insert({ endpoint, device_id: deviceId, ...connection })
      .select("endpoint");
  if (error) {
    if (error.code === "23505") return NextResponse.json({ error: "Subscription changed. Please retry." }, { status: 409 });
    return pushFailure(error);
  }
  if (!saved?.length) return NextResponse.json({ error: "Unknown subscription" }, { status: 404 });
  // Carries preferences, digest, quiet hours and follows over from whatever
  // endpoint this device used before, and retires it, in one transaction. If it
  // fails the old row is still there and the client's retry finishes the job.
  const { data: superseded, error: adoptError } = await supabase.rpc("adopt_push_endpoint", {
    p_device_id: deviceId, p_endpoint: endpoint,
  });
  if (adoptError) return pushFailure(adoptError);
  const restored = validPrefsBody(body.prefs);
  if (restored) {
    const { error: restoreError } = await supabase.from("push_subscriptions").update(prefsColumns(restored))
      .eq("endpoint", endpoint).eq("device_id", deviceId).is("prefs_set_at", null);
    if (restoreError) return pushFailure(restoreError);
  }
  // What this device is now on, for the client to keep: when an endpoint dies its
  // row goes with it, and the client's copy is then the only one left.
  const { data: row, error: rowError } = await supabase.from("push_subscriptions").select(PREFS_COLUMNS)
    .eq("endpoint", endpoint).eq("device_id", deviceId).maybeSingle();
  // Alerts are on whether or not this could be read back; the next save asks again.
  if (rowError) console.error("[push] database:", rowError.message);
  return NextResponse.json({ ok: true, superseded: superseded ?? 0, ...(row ? prefsReply(row) : {}) }, { status: 201 });
}

export async function DELETE(req: Request) {
  const deviceId = await pushDevice(req);
  if (typeof deviceId !== "string") return deviceId;
  const body = await pushBody(req);
  if (!body) return NextResponse.json({ error: "Invalid JSON object" }, { status: 400 });
  if (!isPushEndpoint(body.endpoint)) return NextResponse.json({ error: "Invalid endpoint" }, { status: 422 });
  const denied = await requireOwnedSubscription(deviceId, body.endpoint);
  if (denied) return denied;
  // Every row this device holds: "off" must not leave an older endpoint ringing.
  const { error } = await supabase.from("push_subscriptions").delete().eq("device_id", deviceId);
  if (error) return pushFailure(error);
  return NextResponse.json({ ok: true });
}
