import "server-only";
import { createHmac } from "node:crypto";
import { isIP } from "node:net";
import { supabase } from "./supabase";

// Guessing codes is the one thing an outsider can do here, so enrolment is
// limited. Generous per address, because a whole station can sit behind one
// router and enrol on the same training night.
export const ENROL_WINDOW_SECONDS = 10 * 60;
export const ENROL_PER_IP = 30;
// Everyone together: holds when the guesses come from thousands of addresses.
// At this rate an 8-character code is still centuries of guessing.
export const ENROL_GLOBAL = 300;

/**
 * The caller's address as the platform saw it, or null when nothing trustworthy
 * says. Only believed on Vercel, whose proxy overwrites this header; anywhere
 * else a client could send it itself and pick a fresh identity per guess. The
 * familiar x-forwarded-for is not used at all, for the same reason.
 */
export function clientAddress(req: Request): string | null {
  if (!process.env.VERCEL) return null;
  const header = req.headers.get("x-vercel-forwarded-for") ?? req.headers.get("x-real-ip") ?? "";
  // One address in practice; the last is the one nearest our own proxy.
  const ip = header.split(",").pop()!.trim().toLowerCase();
  const version = isIP(ip);
  if (version !== 6) return version ? ip : null;
  if (ip.startsWith("::ffff:") && isIP(ip.slice(7)) === 4) return ip.slice(7);
  // An IPv6 customer owns a whole /64, so count that rather than one address in it.
  const [head, tail] = ip.split("::");
  const groups = head ? head.split(":") : [];
  const rest = tail ? tail.split(":") : [];
  const full = tail === undefined ? groups
    : [...groups, ...Array(Math.max(0, 8 - groups.length - rest.length)).fill("0"), ...rest];
  return full.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(":") + "::/64";
}

/** Keyed, because a bare hash of an IPv4 address is reversed by trying them all. */
function addressKey(ip: string): string {
  const secret = process.env.SUPABASE_JWT_SECRET;
  if (!secret) throw new Error("SUPABASE_JWT_SECRET is not set");
  return createHmac("sha256", secret).update(`enrol-ip:${ip}`).digest("hex");
}

async function allowed(key: string, limit: number): Promise<boolean> {
  const { data, error } = await supabase.rpc("check_rate_limit", {
    p_key: key, p_limit: limit, p_window_seconds: ENROL_WINDOW_SECONDS,
  });
  if (error || typeof data !== "boolean") throw new Error(`Rate limiter failed: ${error?.code ?? "no answer"}`);
  return data;
}

/**
 * May this caller try a code? Throws if the limiter can't answer, and enrolment
 * then refuses (503). Failing closed is the cheap choice here: the limiter lives
 * in the same database enrolment needs anyway, so open would rescue almost
 * nobody and would hand a guesser a way round the limit. Enrolled devices never
 * come through here, so a broken limiter can't affect them.
 *
 * Address first, and stop there if it's over: otherwise one blocked guesser could
 * keep spending everybody's shared allowance.
 */
export async function mayEnrol(req: Request): Promise<boolean> {
  const ip = clientAddress(req);
  if (ip && !(await allowed(`enrol:ip:${addressKey(ip)}`, ENROL_PER_IP))) return false;
  return allowed("enrol:all", ENROL_GLOBAL);
}
