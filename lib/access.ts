import "server-only";
import { NextResponse } from "next/server";
import { SignJWT, jwtVerify } from "jose";
import { supabase } from "./supabase";

// Access tokens for the invite-link gate.
//
// A device's durable credential is the random token minted during enrollment
// (held in an HttpOnly cookie; see access-session.ts). The board can't use that
// token directly for Supabase Realtime, so /api/session exchanges it for a short-lived
// JWT signed with the project's JWT secret. Because it's signed with that
// secret and carries role=authenticated, Supabase Realtime and our own API both
// accept it, which lets the incidents table stay locked to anon while enrolled
// devices still get the live feed. API verification also checks live revocation.

function signingSecret(): Uint8Array {
  const secret = process.env.SUPABASE_JWT_SECRET;
  if (!secret || secret.length < 32) throw new Error("SUPABASE_JWT_SECRET must contain at least 32 characters");
  return new TextEncoder().encode(secret);
}
const AUDIENCE = "authenticated";
const TTL = "1h"; // keep short so revocation is timely; client re-exchanges

/** Mint a Supabase-compatible access token for an enrolled device. */
export async function mintAccessToken(deviceId: string): Promise<string> {
  return new SignJWT({ role: AUDIENCE })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(deviceId)
    .setAudience(AUDIENCE)
    .setIssuedAt()
    .setExpirationTime(TTL)
    .sign(signingSecret());
}

/** The device id an access token was signed for, or null. Says nothing about
 *  whether that device is still allowed in — callers must check the database. */
async function signedDeviceId(token: string): Promise<string | null> {
  try {
    const { payload } = await jwtVerify(token, signingSecret(), {
      audience: AUDIENCE,
      algorithms: ["HS256"],
      requiredClaims: ["sub", "iat", "exp"],
      maxTokenAge: TTL,
    });
    return payload.role === AUDIENCE && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

/** The device row behind a token, only while it and its member are both active. */
function activeDevice(deviceId: string) {
  return supabase
    .from("member_devices")
    .select("id, is_admin, member:members!inner(id)")
    .eq("id", deviceId)
    .is("revoked_at", null)
    .is("member.revoked_at", null)
    .maybeSingle();
}

/** Verify an access token; returns the active device id or null if invalid. */
export async function verifyAccessToken(token: string): Promise<string | null> {
  try {
    const deviceId = await signedDeviceId(token);
    if (!deviceId) return null;
    // Service-role API queries bypass RLS, so verify revocation on every call.
    const { data, error } = await activeDevice(deviceId);
    if (error) {
      console.error("Access verification failed", error.code);
      return null;
    }
    return data ? deviceId : null;
  } catch {
    return null;
  }
}

/**
 * The calling admin's device id, or the response to refuse them with.
 *
 * `is_admin` is read from the database on every call and nowhere else: not from
 * the token's claims, not from anything the client says. Clearing the flag (or
 * revoking the device) therefore takes effect on the very next request, not when
 * the hour-long access token runs out.
 */
export async function requireAdmin(req: Request): Promise<string | NextResponse> {
  const refuse = (status: number, error: string) => NextResponse.json({ error }, { status });
  const token = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  const deviceId = token ? await signedDeviceId(token) : null;
  if (!deviceId) return refuse(401, "Unauthorized");
  try {
    const { data, error } = await activeDevice(deviceId);
    if (error) {
      console.error("Admin verification failed", error.code);
      return refuse(503, "Unable to check admin access. Please try again.");
    }
    if (!data) return refuse(401, "Unauthorized");
    if (data.is_admin !== true) return refuse(403, "This device isn't an admin.");
    return deviceId;
  } catch {
    return refuse(503, "Unable to check admin access. Please try again.");
  }
}
