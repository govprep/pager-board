import "server-only";
import { NextResponse } from "next/server";
import { verifyAccessToken } from "@/lib/access";

export const PRIVATE = { "Cache-Control": "private, no-store" };

/** A console route: members only, and nothing it says is kept by a shared cache. */
export function memberRoute(handler: (req: Request) => Promise<Response>) {
  return async (req: Request): Promise<Response> => {
    const auth = req.headers.get("authorization") ?? "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    if (!token || !(await verifyAccessToken(token))) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: PRIVATE });
    }
    return handler(req);
  };
}

/** The cause goes to the log; it can name a URL with our Xweather keys in it, so only its message does. */
export function unavailable(what: string, error: unknown): Response {
  console.error(`[console] ${what}:`, error instanceof Error ? error.message : "failed");
  return NextResponse.json({ error: `${what} unavailable` }, { status: 503, headers: PRIVATE });
}

export const png = (body: BodyInit, headers: Record<string, string> = {}) =>
  new Response(body, { headers: { "Content-Type": "image/png", ...PRIVATE, ...headers } });
