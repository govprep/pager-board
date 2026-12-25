/**
 * An in-memory stand-in for Supabase's REST API, for the access tests that must
 * run without a real Postgres (the *.sql.test.ts files cover that side).
 *
 * It always returns WHOLE rows, tokens and hashes included, whatever columns were
 * asked for. So a route that passes a row straight through is caught leaking.
 */
type Row = Record<string, any>;

export function fakeDb() {
  const tables: Record<string, Row[]> = { members: [], member_devices: [], push_subscriptions: [] };
  const state = {
    down: false, rpc: {} as Record<string, (args: Row) => unknown>,
    requests: [] as string[], writes: [] as { method: string; table: string; body: Row | null }[],
  };
  const embed = (table: string, row: Row): Row => {
    if (table === "member_devices") {
      return { ...row, member: tables.members.find((m) => m.id === row.member_id) ?? null,
        push_subscriptions: tables.push_subscriptions.filter((s) => s.device_id === row.id) };
    }
    if (table === "members") {
      return { ...row, member_devices: tables.member_devices.filter((d) => d.member_id === row.id).map((d) => embed("member_devices", d)) };
    }
    return row;
  };
  const matches = (row: Row, url: URL) => [...url.searchParams].every(([key, expr]) => {
    if (["select", "order", "limit", "offset", "columns"].includes(key)) return true;
    const value = key.split(".").reduce<any>((v, k) => v?.[k], row);
    // PostgREST's !inner: a filter on a missing parent drops the row.
    if (key.includes(".") && row[key.split(".")[0]] == null) return false;
    if (expr === "is.null") return value == null;
    if (expr.startsWith("eq.")) return value != null && String(value) === expr.slice(3);
    throw new Error(`Unsupported filter: ${key}=${expr}`);
  });

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    const url = new URL(req.url);
    state.requests.push(`${req.method} ${decodeURIComponent(url.pathname + url.search)}`);
    if (state.down) return Response.json({ code: "TEST1", message: "database unavailable" }, { status: 400 });
    const target = url.pathname.replace("/rest/v1/", "");
    if (target.startsWith("rpc/")) return Response.json(state.rpc[target.slice(4)](await req.json()));
    const rows = tables[target];
    if (!rows) throw new Error(`Unknown table: ${target}`);
    const body = ["POST", "PATCH"].includes(req.method) ? await req.json() as Row : null;
    if (req.method !== "GET") state.writes.push({ method: req.method, table: target, body });
    let hit: Row[];
    if (req.method === "POST") {
      hit = [{ id: crypto.randomUUID(), created_at: new Date().toISOString(), revoked_at: null, ...body }];
      rows.push(...hit);
    } else {
      hit = rows.filter((r) => matches(embed(target, r), url));
      if (req.method === "PATCH") hit.forEach((r) => Object.assign(r, body));
      if (req.method === "DELETE") tables[target] = rows.filter((r) => !hit.includes(r));
    }
    const result = hit.map((r) => embed(target, r));
    if (!(req.headers.get("accept") ?? "").includes("vnd.pgrst.object")) return Response.json(result);
    return result.length === 1 ? Response.json(result[0])
      : Response.json({ code: "PGRST116", details: `The result contains ${result.length} rows`, message: "not one row" }, { status: 406 });
  };
  return { fetch, tables, state };
}

/** Point the app's environment at the fake, and put everything back afterwards. */
export function useFakeSupabase(t: { after(fn: () => void): void }, fetch: typeof globalThis.fetch, extra: Record<string, string | undefined> = {}) {
  const env: Record<string, string | undefined> = {
    NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:1",
    SUPABASE_SERVICE_ROLE_KEY: "local-test-service-key",
    SUPABASE_JWT_SECRET: "local-only-test-secret-32-characters-minimum",
    BOARD_URL: undefined, INGEST_API_KEY: undefined, VERCEL: undefined, ...extra,
  };
  const previous = Object.keys(env).map((k) => [k, process.env[k]] as const);
  const originalFetch = globalThis.fetch;
  const apply = (entries: Iterable<readonly [string, string | undefined]>) => {
    for (const [k, v] of entries) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };
  apply(Object.entries(env));
  globalThis.fetch = fetch;
  t.after(() => { globalThis.fetch = originalFetch; apply(previous); });
}
