import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { mintAccessToken } from "@/lib/access";
import {
  clearDeviceCookie, cookieDueForRenewal, crossSiteRefusal, findDevice, presentedTokens, setDeviceCookie,
} from "@/lib/access-session";

export const dynamic = "force-dynamic";

// POST /api/session -> { accessToken, label, isAdmin }
//
// The device is known by its cookie, or by a legacy `{ token }` from localStorage,
// which is moved onto the cookie here. The statuses matter to the client:
//   401  no credential at all        -> ask for a code
//   403  credential turned off       -> say so (and keep it: access can come back)
//   503  can't tell right now        -> keep everything, try again
export async function POST(req: Request) {
  const crossSite = crossSiteRefusal(req);
  if (crossSite) return crossSite;
  try {
    const presented = await presentedTokens(req);
    if (!presented.length) {
      return NextResponse.json({ error: "This device isn't enrolled." }, { status: 401 });
    }
    for (const { token, fromCookie } of presented) {
      const device = await findDevice(token);
      if (!device?.active) continue;

      const accessToken = await mintAccessToken(device.id);
      // Presence is best effort; a failed stamp must not invalidate a valid login.
      const { error: seenError } = await supabase
        .from("member_devices")
        .update({ last_seen_at: new Date().toISOString() })
        .eq("id", device.id);
      if (seenError) console.error("Device presence update failed", seenError.code);

      const res = NextResponse.json(
        { accessToken, label: device.label, isAdmin: device.isAdmin },
        { headers: { "Cache-Control": "no-store" } },
      );
      if (!fromCookie || cookieDueForRenewal(device)) setDeviceCookie(req, res, token);
      return res;
    }
    // The cookie is left alone. It opens nothing while access is off, it works
    // again if an admin turns access back on, and clearing it here could wipe out
    // one that another tab has just been given.
    return NextResponse.json({ error: "Access revoked" }, { status: 403 });
  } catch (error) {
    console.error("Session failed", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Unable to start a session. Please try again." }, { status: 503 });
  }
}

// DELETE /api/session -> sign this device out for good: the row is revoked, which
// frees its place on the code, its alerts are removed, and the cookie goes. Safe to repeat. On a database
// failure the cookie stays, so the client can say it didn't work and try again
// rather than leave a live credential nobody can see.
export async function DELETE(req: Request) {
  const crossSite = crossSiteRefusal(req);
  if (crossSite) return crossSite;
  try {
    for (const { token } of await presentedTokens(req)) {
      const device = await findDevice(token);
      if (!device || device.revokedAt) continue;
      const { error } = await supabase
        .from("member_devices")
        .update({ revoked_at: new Date().toISOString() })
        .eq("id", device.id);
      if (error) throw new Error(`Device revocation failed: ${error.code}`);
      // Nothing is sent to a revoked device, so this is only tidying up and a
      // failure must not make the sign-out look like one.
      const { error: alertsError } = await supabase.from("push_subscriptions").delete().eq("device_id", device.id);
      if (alertsError) console.error("Alert removal at sign-out failed", alertsError.code);
    }
    const res = NextResponse.json({ ok: true });
    clearDeviceCookie(req, res);
    return res;
  } catch (error) {
    console.error("Sign-out failed", error instanceof Error ? error.message : error);
    return NextResponse.json({ error: "Couldn't sign out. Please try again." }, { status: 503 });
  }
}
