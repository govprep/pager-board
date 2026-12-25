import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { supabase } from "./supabase";

// The device's durable credential: a random token the browser keeps in an
// HttpOnly cookie, where a script injected into the page can't read it, and the
// database keeps only as a SHA-256. (Unsalted is right here: the token is 192
// random bits, so there is no dictionary to try against a leaked hash.)

export const DEVICE_COOKIE = "bh_device";
const MAX_AGE_SECONDS = 400 * 24 * 60 * 60; // the longest browsers will honour
const RENEW_AFTER_MS = 24 * 60 * 60 * 1000;

export interface Device {
  id: string;
  label: string;
  isAdmin: boolean;
  /** Neither the device nor its member has been turned off. */
  active: boolean;
  revokedAt: string | null;
  lastSeenAt: string | null;
}

export function newDeviceToken(): string {
  return randomBytes(24).toString("base64url");
}

export function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

const usable = (token: unknown): token is string =>
  typeof token === "string" && token.length > 0 && token.length <= 256;

function cookieToken(req: Request): string | null {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1 || part.slice(0, eq).trim() !== DEVICE_COOKIE) continue;
    try {
      const value = decodeURIComponent(part.slice(eq + 1).trim());
      return usable(value) ? value : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * Every credential the request carries, cookie first. The second is a legacy
 * token still in the browser's localStorage; it stays a real fallback, so a dead
 * cookie can't shut out a device whose stored token is still good.
 */
export async function presentedTokens(req: Request): Promise<{ token: string; fromCookie: boolean }[]> {
  const cookie = cookieToken(req);
  let stored: unknown;
  try {
    stored = (await req.json())?.token;
  } catch {
    // No body is the normal case once a device is on the cookie.
  }
  return [
    ...(cookie ? [{ token: cookie, fromCookie: true }] : []),
    ...(usable(stored) && stored !== cookie ? [{ token: stored, fromCookie: false }] : []),
  ];
}

const COLUMNS = "id, is_admin, revoked_at, last_seen_at, member:members(label, revoked_at)";
type Member = { label: string; revoked_at: string | null };
type Row = {
  id: string; is_admin: boolean; revoked_at: string | null; last_seen_at: string | null;
  member: Member | Member[] | null;
};

/** Look a device up by its token. Null when there's no such device; throws when
 *  the database can't say, which must never be mistaken for "revoked". */
export async function findDevice(token: string): Promise<Device | null> {
  const hash = hashDeviceToken(token);
  const byHash = await supabase.from("member_devices").select(COLUMNS).eq("token_hash", hash).maybeSingle();
  if (byHash.error) throw new Error(`Device lookup failed: ${byHash.error.code}`);
  let row = byHash.data as Row | null;
  if (!row) {
    // Enrolled by the previous app version after the migration had hashed the
    // rest: only the plaintext is there. Match on it once and fill the hash in.
    const byToken = await supabase.from("member_devices").select(COLUMNS)
      .eq("device_token", token).is("token_hash", null).maybeSingle();
    if (byToken.error) throw new Error(`Device lookup failed: ${byToken.error.code}`);
    row = byToken.data as Row | null;
    if (row) {
      const { error } = await supabase.from("member_devices").update({ token_hash: hash })
        .eq("id", row.id).is("token_hash", null);
      // Not fatal: the plaintext still matches next time.
      if (error) console.error("Device token backfill failed", error.code);
    } else {
      // Another tab may have backfilled between the two lookups above.
      const again = await supabase.from("member_devices").select(COLUMNS).eq("token_hash", hash).maybeSingle();
      if (again.error) throw new Error(`Device lookup failed: ${again.error.code}`);
      row = again.data as Row | null;
    }
  }
  if (!row) return null;
  const member = Array.isArray(row.member) ? row.member[0] : row.member;
  return {
    id: row.id,
    label: member?.label ?? "",
    isAdmin: row.is_admin === true,
    active: !row.revoked_at && !!member && !member.revoked_at,
    revokedAt: row.revoked_at,
    lastSeenAt: row.last_seen_at,
  };
}

/**
 * Whether the request's cookie is a working device that `code` was given to:
 * someone entering their code again on a device that is already in. Only the
 * caller's own member is ever compared, so it says nothing about any other code.
 */
export async function alreadyEnrolledWith(req: Request, code: string): Promise<boolean> {
  const token = cookieToken(req);
  const device = token ? await findDevice(token) : null;
  if (!device?.active) return false;
  const { data, error } = await supabase.from("member_devices")
    .select("member:members(code, invite_token)").eq("id", device.id).maybeSingle();
  if (error) throw new Error(`Device lookup failed: ${error.code}`);
  const found = data?.member as Codes | Codes[] | null | undefined;
  const member = Array.isArray(found) ? found[0] : found;
  // As enroll_device_v2 compares them: codes loosely, the long link token exactly.
  const typed = code.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  return !!member && ((!!typed && member.code?.toLowerCase() === typed) || member.invite_token === code);
}
type Codes = { code: string | null; invite_token: string | null };

/**
 * Re-issue a working cookie about once a day, not on every call. Each re-issue
 * can cross on the wire with a sign-out and re-enrolment in another tab and put
 * the dead token back over the new one; daily makes that vanishingly rare while
 * still sliding the 400 days along.
 */
export function cookieDueForRenewal(device: Device): boolean {
  return !device.lastSeenAt || Date.now() - Date.parse(device.lastSeenAt) > RENEW_AFTER_MS;
}

function writeCookie(req: Request, res: NextResponse, value: string, maxAge: number) {
  const { protocol, hostname } = new URL(req.url);
  const localHttp = protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
  res.cookies.set(DEVICE_COOKIE, value, {
    httpOnly: true, secure: !localHttp, sameSite: "strict", path: "/", maxAge,
  });
}

export function setDeviceCookie(req: Request, res: NextResponse, token: string) {
  writeCookie(req, res, token, MAX_AGE_SECONDS);
}

export function clearDeviceCookie(req: Request, res: NextResponse) {
  writeCookie(req, res, "", 0);
}

/**
 * Refuse a request another site made the browser send. SameSite=Strict governs
 * which requests carry the cookie, not whether a hostile form post may SET one,
 * which would quietly enrol the visitor as somebody else. Browsers too old to
 * send the header are let through, as they always were.
 */
export function crossSiteRefusal(req: Request): NextResponse | null {
  const site = req.headers.get("sec-fetch-site");
  if (!site || site === "same-origin" || site === "none") return null;
  return NextResponse.json({ error: "Open BelterHub directly and try again." }, { status: 403 });
}
