import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { validPrefsBody } from "@/lib/alert-prefs";
import { prefsColumns, pushBody, pushDevice, pushFailure } from "@/lib/push-auth";
import { isPushEndpoint } from "@/lib/push-validation";

export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  const deviceId = await pushDevice(req);
  if (typeof deviceId !== "string") return deviceId;
  const endpoint = new URL(req.url).searchParams.get("endpoint");
  if (!isPushEndpoint(endpoint)) return NextResponse.json({ error: "Invalid endpoint" }, { status: 422 });
  const { data, error } = await supabase.from("push_subscriptions")
    .select("alert_all, lgas, stations, fire_digest, quiet_start, quiet_end, prefs_set_at")
    .eq("endpoint", endpoint).eq("device_id", deviceId).maybeSingle();
  if (error) return pushFailure(error);
  if (!data) return NextResponse.json({ error: "Unknown subscription" }, { status: 404 });
  return NextResponse.json({
    prefs: {
      alertAll: data.alert_all,
      lgas: data.lgas,
      stations: data.stations,
      fireDigest: data.fire_digest,
      quietStart: data.quiet_start,
      quietEnd: data.quiet_end,
    },
    chosen: !!data.prefs_set_at,
  });
}

export async function PUT(req: Request) {
  const deviceId = await pushDevice(req);
  if (typeof deviceId !== "string") return deviceId;
  const body = await pushBody(req);
  if (!body) return NextResponse.json({ error: "Invalid JSON object" }, { status: 400 });
  if (!isPushEndpoint(body.endpoint)) return NextResponse.json({ error: "Invalid endpoint" }, { status: 422 });
  const prefs = validPrefsBody(body);
  if (!prefs) return NextResponse.json({ error: "Invalid preferences" }, { status: 422 });
  // A tab loaded before quiet hours existed doesn't send them; saving its areas
  // must not switch off a setting it can't see.
  const { quiet_start, quiet_end, ...columns } = prefsColumns(prefs);
  const quiet = "quietStart" in body || "quietEnd" in body ? { quiet_start, quiet_end } : {};
  const { data, error } = await supabase.from("push_subscriptions").update({
    ...columns, ...quiet,
  }).eq("endpoint", body.endpoint).eq("device_id", deviceId).select("endpoint");
  if (error) return pushFailure(error);
  if (!data?.length) return NextResponse.json({ error: "Unknown subscription" }, { status: 404 });
  return NextResponse.json({ ok: true, prefs });
}
