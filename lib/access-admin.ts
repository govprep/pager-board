import "server-only";
import { NextResponse } from "next/server";
import { supabase } from "./supabase";
import { generateCode, inviteLink } from "./access-code";

// Shared by the /api/admin routes. Two rules hold throughout: columns are listed
// by name, so a token or its hash can't come along with a `*`; and nothing here
// writes is_admin, which only the owner sets, by hand, in the database.

export const MAX_DEVICES_LIMIT = 50;
const MEMBER_COLUMNS = "id, label, code, max_devices, created_at, revoked_at";
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

type MemberRow = {
  id: string; label: string; code: string | null; max_devices: number;
  created_at: string; revoked_at: string | null;
};
type DeviceRow = {
  id: string; user_agent: string | null; claimed_at: string; last_seen_at: string | null;
  revoked_at: string | null; is_admin: boolean; push_subscriptions: { device_id: string }[] | null;
};

export const adminError = (status: number, error: string) => NextResponse.json({ error }, { status });
export const isUuid = (value: string) => UUID.test(value);

export function adminFailure(error: unknown): NextResponse {
  console.error("[admin] database:", (error as { code?: string })?.code ?? error);
  return adminError(503, "Couldn't reach the database. Please try again.");
}

function memberJson(req: Request, m: MemberRow) {
  // BOARD_URL is the canonical host. Without it, the host this admin is on.
  const base = process.env.BOARD_URL || new URL(req.url).origin;
  return {
    id: m.id,
    label: m.label,
    code: m.code,
    link: m.code ? inviteLink(base, m.code) : null,
    maxDevices: m.max_devices,
    createdAt: m.created_at,
    revokedAt: m.revoked_at,
  };
}

export async function listMembers(req: Request) {
  const PAGE = 1000; // PostgREST's own cap, past which it silently stops
  const rows: (MemberRow & { member_devices: DeviceRow[] | null })[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase.from("members")
      .select(`${MEMBER_COLUMNS}, member_devices(id, user_agent, claimed_at, last_seen_at, revoked_at, is_admin, push_subscriptions(device_id))`)
      .order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw error;
    rows.push(...(data as unknown as typeof rows));
    if (data.length < PAGE) break;
  }
  return rows.map((m) => ({
    ...memberJson(req, m),
    devices: (m.member_devices ?? []).map((d) => ({
      id: d.id,
      userAgent: d.user_agent,
      claimedAt: d.claimed_at,
      lastSeenAt: d.last_seen_at,
      revokedAt: d.revoked_at,
      isAdmin: d.is_admin,
      alerts: !d.revoked_at && !!d.push_subscriptions?.length,
    })),
  }));
}

export async function memberIdOf(deviceId: string): Promise<string | null> {
  const { data, error } = await supabase.from("member_devices").select("member_id").eq("id", deviceId).maybeSingle();
  if (error) throw error;
  return data?.member_id ?? null;
}

interface MemberInput { label?: string; maxDevices?: number; revoked?: boolean; newCode?: true }

/** Read a request body, allowing only the named fields. An unknown one is an
 *  error rather than ignored, so an attempt to send isAdmin says no out loud. */
export async function readMemberInput(
  req: Request, fields: (keyof MemberInput)[],
): Promise<MemberInput | NextResponse> {
  let body: unknown;
  try { body = await req.json(); } catch { /* handled below */ }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return adminError(400, "Invalid JSON object");
  const input = body as Record<string, unknown>;
  const unknown = Object.keys(input).find((k) => !(fields as string[]).includes(k));
  if (unknown !== undefined) return adminError(422, `"${unknown.slice(0, 40)}" can't be set here.`);
  if ("label" in input) {
    // Control characters would let a name break up the list or the CLI's output.
    const label = typeof input.label === "string"
      ? input.label.replace(/[\u0000-\u001f\u007f]+/g, " ").trim() : "";
    if (!label || label.length > 80) return adminError(422, "Enter a name of up to 80 characters.");
    input.label = label;
  }
  if ("maxDevices" in input) {
    const n = input.maxDevices;
    if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > MAX_DEVICES_LIMIT) {
      return adminError(422, `The device limit must be a whole number from 1 to ${MAX_DEVICES_LIMIT}.`);
    }
  }
  if ("revoked" in input && typeof input.revoked !== "boolean") return adminError(422, "Invalid access setting");
  if ("newCode" in input && input.newCode !== true) return adminError(422, "Invalid code request");
  return input as MemberInput;
}

/** Run a write with a fresh code, drawing again if that code is already taken. */
async function withFreshCode(
  write: (code: string) => PromiseLike<{ data: unknown; error: { code: string } | null }>,
) {
  for (let attempt = 0; ; attempt++) {
    const { data, error } = await write(generateCode());
    if (!error) return data as MemberRow | null;
    if (error.code !== "23505" || attempt === 4) throw error;
  }
}

export async function createMember(req: Request, label: string, maxDevices: number) {
  const row = await withFreshCode((code) => supabase.from("members")
    .insert({ label, code, max_devices: maxDevices }).select(MEMBER_COLUMNS).single());
  return memberJson(req, row!);
}

/** Null when there's no such member. */
export async function updateMember(req: Request, id: string, input: MemberInput) {
  const changes: Record<string, unknown> = {};
  if (input.label !== undefined) changes.label = input.label;
  if (input.maxDevices !== undefined) changes.max_devices = input.maxDevices;
  if (input.revoked !== undefined) changes.revoked_at = input.revoked ? new Date().toISOString() : null;
  const write = (extra: Record<string, unknown>) => supabase.from("members")
    .update({ ...changes, ...extra }).eq("id", id).select(MEMBER_COLUMNS).maybeSingle();
  let row: MemberRow | null;
  if (input.newCode) {
    // The old long invite link enrols too, so replacing the code has to end it as
    // well or the leaked link this is usually for would go on working.
    row = await withFreshCode((code) => write({ code, invite_token: null }));
  } else {
    const { data, error } = await write({});
    if (error) throw error;
    row = data as MemberRow | null;
  }
  return row && memberJson(req, row);
}
