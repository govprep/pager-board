import "server-only";
import { NextResponse } from "next/server";
import * as access from "./access";

export type AdminGate = (req: Request) => Promise<string | NextResponse>;

/**
 * requireAdmin from lib/access.ts, or a closed door if that build doesn't have
 * it. Looked up by name so this compiles before and after the access work
 * merges; once it has, this file can become a plain re-export.
 */
export function gateFrom(module: object): AdminGate {
  const gate = (module as { requireAdmin?: AdminGate }).requireAdmin;
  return gate ?? (async () => NextResponse.json({ error: "Admin access is unavailable" }, { status: 503 }));
}

export const requireAdmin: AdminGate = (req) => gateFrom(access)(req);
