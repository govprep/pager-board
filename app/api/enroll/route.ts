import { NextResponse } from "next/server";
import { supabase } from "@/lib/supabase";
import { alreadyEnrolledWith, crossSiteRefusal, hashDeviceToken, newDeviceToken, setDeviceCookie } from "@/lib/access-session";
import { ENROL_WINDOW_SECONDS, mayEnrol } from "@/lib/access-limit";

export const dynamic = "force-dynamic";

const refuse = (error: string, status: number, headers?: HeadersInit) =>
  NextResponse.json({ error }, { status, headers });
// The previous version of the app expects a token in the reply and, finding none,
// shows `error`: a tab still running it says this instead of "Couldn't enrol".
// The current version goes by the status and ignores it.
const ENROLLED = { ok: true, error: "You're in. Reload this page." };
const UNAVAILABLE = "Unable to enrol right now. Please try again.";

// POST /api/enroll { code, userAgent } -> 201 and the device cookie. The token is
// never in the body: nothing on the page should be able to read it. A device that
// is already in on the same person's code gets 200 and no second place on it.
// The RPC locks the member row so concurrent requests cannot exceed its cap.
export async function POST(req: Request) {
  const crossSite = crossSiteRefusal(req);
  if (crossSite) return crossSite;
  let body: { code?: unknown; invite?: unknown; userAgent?: unknown } | null;
  try {
    body = await req.json();
  } catch {
    return refuse("Enter your access code.", 400);
  }
  const rawCode = body?.code ?? body?.invite;
  const code = typeof rawCode === "string" ? rawCode.trim() : "";
  if (!code || code.length > 256) return refuse("Enter your access code.", 400);

  try {
    if (!(await mayEnrol(req))) {
      return refuse("Too many codes tried. Wait 10 minutes, then try again.", 429, {
        "Retry-After": String(ENROL_WINDOW_SECONDS),
      });
    }
    if (await alreadyEnrolledWith(req, code)) {
      return NextResponse.json(ENROLLED, { headers: { "Cache-Control": "no-store" } });
    }
    const token = newDeviceToken();
    const { data, error } = await supabase.rpc("enroll_device_v2", {
      p_code: code,
      p_token_hash: hashDeviceToken(token),
      p_user_agent: typeof body?.userAgent === "string" ? body.userAgent.slice(0, 400) : "",
    });
    if (error) {
      console.error("Device enrollment failed", error.code);
      return refuse(UNAVAILABLE, 503);
    }
    const result = (data as { device_id: string | null; error_code: string | null }[] | null)?.[0];
    if (result?.error_code === "invalid_code") return refuse("That code isn't valid.", 403);
    if (result?.error_code === "device_limit") {
      return refuse("That code is already used on the maximum number of devices.", 403);
    }
    if (!result?.device_id || result.error_code) return refuse(UNAVAILABLE, 503);
    const res = NextResponse.json(ENROLLED, { status: 201, headers: { "Cache-Control": "no-store" } });
    setDeviceCookie(req, res, token);
    return res;
  } catch (error) {
    console.error("Device enrollment failed", error instanceof Error ? error.message : error);
    return refuse(UNAVAILABLE, 503);
  }
}
