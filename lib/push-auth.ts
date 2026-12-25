import "server-only";
import { NextResponse } from "next/server";
import { verifyAccessToken } from "./access";
import { supabase } from "./supabase";
import type { AlertPrefs } from "./alert-prefs";

export async function pushDevice(req: Request): Promise<string | NextResponse> {
  const token = req.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)?.[1];
  const deviceId = token ? await verifyAccessToken(token) : null;
  return deviceId ?? NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}

export function pushFailure(error: { message: string }): NextResponse {
  console.error("[push] database:", error.message);
  return NextResponse.json({ error: "Unable to update notification settings. Please retry." }, { status: 500 });
}

export async function requireOwnedSubscription(deviceId: string, endpoint: string): Promise<NextResponse | null> {
  const { data, error } = await supabase.from("push_subscriptions")
    .select("endpoint").eq("endpoint", endpoint).eq("device_id", deviceId).maybeSingle();
  if (error) return pushFailure(error);
  return data ? null : NextResponse.json({ error: "Unknown subscription" }, { status: 404 });
}

/** Normalize JSON primitives to null so malformed bodies never become exceptions. */
export async function pushBody(req: Request): Promise<Record<string, unknown> | null> {
  try {
    const value: unknown = await req.json();
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown> : null;
  } catch { return null; }
}

/** Preferences as push_subscriptions columns, stamped as a deliberate choice. */
export function prefsColumns(prefs: AlertPrefs) {
  return {
    alert_all: prefs.alertAll, lgas: prefs.lgas, stations: prefs.stations,
    fire_digest: prefs.fireDigest,
    quiet_start: prefs.quietStart ?? null, quiet_end: prefs.quietEnd ?? null,
    prefs_set_at: new Date().toISOString(),
  };
}

export const PREFS_COLUMNS = "alert_all, lgas, stations, fire_digest, quiet_start, quiet_end, prefs_set_at";

/** The same columns on their way out, as `{ prefs, chosen }`. */
export function prefsReply(row: {
  alert_all: boolean; lgas: string[]; stations: string[]; fire_digest: boolean;
  quiet_start: number | null; quiet_end: number | null; prefs_set_at: string | null;
}): { prefs: AlertPrefs; chosen: boolean } {
  return {
    prefs: {
      alertAll: row.alert_all, lgas: row.lgas, stations: row.stations, fireDigest: row.fire_digest,
      quietStart: row.quiet_start, quietEnd: row.quiet_end,
    },
    chosen: !!row.prefs_set_at,
  };
}
