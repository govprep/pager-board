import type { PGlite } from "@electric-sql/pglite";

/**
 * Enough of PostgREST, over PGlite, for the real supabase-js client to run the
 * access routes against the real schema. Covers what those routes use and throws
 * on anything else, so a route can't pass by having its filter ignored.
 */
const RELATIONS: Record<string, { table: string; on: string; many: boolean }> = {
  "member_devices>members": { table: "members", on: "c.id = p.member_id", many: false },
  "members>member_devices": { table: "member_devices", on: "c.member_id = p.id", many: true },
  "member_devices>push_subscriptions": { table: "push_subscriptions", on: "c.device_id = p.id", many: true },
};
const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`Unsupported identifier: ${s}`);
  return s;
};

function splitTop(s: string): string[] {
  const out: string[] = [];
  let depth = 0, start = 0;
  for (let i = 0; i <= s.length; i++) {
    if (s[i] === "(") depth++;
    else if (s[i] === ")") depth--;
    else if (i === s.length || (s[i] === "," && depth === 0)) { out.push(s.slice(start, i)); start = i + 1; }
  }
  return out;
}

export function postgrestOver(db: PGlite) {
  /** Set to make every request fail, as a database outage would. */
  const state = { down: false, failRpc: "", bodies: [] as string[] };

  async function run(req: Request): Promise<unknown> {
    const url = new URL(req.url);
    const target = url.pathname.replace("/rest/v1/", "");
    if (target.startsWith("rpc/")) {
      const fn = ident(target.slice(4));
      const args = await req.json() as Record<string, unknown>;
      const names = Object.keys(args);
      const call = `${fn}(${names.map((n, i) => `${ident(n)} => $${i + 1}`).join(",")})`;
      const { rows } = await db.query<any>(`select * from ${call}`, Object.values(args));
      return fn === "check_rate_limit" ? rows[0][fn] : rows;
    }
    const table = ident(target);
    const params: unknown[] = [];
    const bind = (v: unknown) => `$${params.push(v)}`;
    const filter = (alias: string, col: string, expr: string) => {
      if (expr === "is.null") return `${alias}.${ident(col)} is null`;
      if (expr.startsWith("eq.")) return `${alias}.${ident(col)}::text = ${bind(expr.slice(3))}`;
      throw new Error(`Unsupported filter: ${col}=${expr}`);
    };
    const top: [string, string][] = [];
    const nested: [string, string, string][] = [];
    for (const [k, v] of url.searchParams) {
      if (["select", "order", "limit", "offset", "columns"].includes(k)) continue;
      const [a, b] = k.split(".");
      if (b) nested.push([a, b, v]); else top.push([k, v]);
    }
    const inner: string[] = [];
    let depth = 0;
    const project = (from: string, alias: string, select: string): string => splitTop(select.replace(/\s+/g, "")).map((item) => {
      const embed = item.match(/^(?:(\w+):)?(\w+)(!inner)?\((.*)\)$/);
      if (!embed) return item === "*" ? `${alias}.*` : `${alias}.${ident(item)}`;
      const [, as, child, isInner, cols] = embed;
      const rel = RELATIONS[`${from}>${child}`];
      if (!rel) throw new Error(`Unsupported embed: ${from}>${child}`);
      const name = as ?? child, c = `c${++depth}`;
      const where = [rel.on.replace("c.", `${c}.`).replace("p.", `${alias}.`),
        ...nested.filter(([a]) => a === name).map(([, col, expr]) => filter(c, col, expr))].join(" and ");
      if (isInner) inner.push(`exists (select 1 from public.${rel.table} ${c} where ${where})`);
      const body = `(select to_jsonb(x) from (select ${project(rel.table, c, cols)}) x)`;
      return rel.many
        ? `(select coalesce(jsonb_agg(${body}), '[]') from public.${rel.table} ${c} where ${where}) as "${name}"`
        : `(select ${body} from public.${rel.table} ${c} where ${where}) as "${name}"`;
    }).join(", ");

    const select = url.searchParams.get("select");
    const wantRows = req.method === "GET" || (req.headers.get("prefer") ?? "").includes("return=representation");
    let sql: string;
    if (req.method === "POST") {
      const row = await req.json() as Record<string, unknown>;
      const cols = Object.keys(row).map(ident);
      sql = `insert into public.${table} (${cols}) values (${Object.values(row).map(bind)})`;
    } else if (req.method === "GET") {
      const cols = project(table, "t", select ?? "*");
      const where = [...top.map(([c, e]) => filter("t", c, e)), ...inner];
      const order = (url.searchParams.get("order") ?? "").split(",").filter(Boolean)
        .map((o) => { const [c, d = "asc"] = o.split("."); return `t.${ident(c)} ${d === "desc" ? "desc" : "asc"}`; });
      sql = `select ${cols} from public.${table} t` + (where.length ? ` where ${where.join(" and ")}` : "")
        + (order.length ? ` order by ${order}` : "")
        + ` limit ${Number(url.searchParams.get("limit") ?? 1000)} offset ${Number(url.searchParams.get("offset") ?? 0)}`;
      return (await db.query(sql, params)).rows;
    } else {
      const set = req.method === "PATCH"
        ? Object.entries(await req.json() as object).map(([c, v]) => `${ident(c)} = ${bind(v)}`).join(", ") : "";
      if (!top.length) throw new Error("Refusing an unfiltered write");
      const where = top.map(([c, e]) => filter("t", c, e)).join(" and ");
      sql = set ? `update public.${table} t set ${set} where ${where}` : `delete from public.${table} t where ${where}`;
    }
    if (!wantRows) { await db.query(sql, params); return null; }
    return (await db.query(`${sql} returning ${splitTop(select ?? "*").map((c) => c === "*" ? c : ident(c))}`, params)).rows;
  }

  const fetch: typeof globalThis.fetch = async (input, init) => {
    const req = new Request(input as RequestInfo, init);
    if (state.down || (state.failRpc && req.url.endsWith(state.failRpc))) {
      return Response.json({ code: "TEST1", message: "database unavailable" }, { status: 400 });
    }
    try {
      const result = await run(req);
      if (result === null) return new Response(null, { status: 204 });
      const single = (req.headers.get("accept") ?? "").includes("vnd.pgrst.object");
      if (!single) return Response.json(result);
      const rows = result as unknown[];
      return rows.length === 1 ? Response.json(rows[0])
        : Response.json({ code: "PGRST116", details: `The result contains ${rows.length} rows`, message: "not one row" }, { status: 406 });
    } catch (error) {
      const e = error as { code?: string; message: string };
      if (!e.code) throw error; // an unsupported query is a broken test, not a DB error
      return Response.json({ code: e.code, message: e.message }, { status: 400 });
    }
  };
  return { fetch, state };
}
