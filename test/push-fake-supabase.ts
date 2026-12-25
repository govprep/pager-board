// Just enough of supabase-js's query builder, over a real in-process Postgres,
// to run the push route handlers against the real schema and functions. Only the
// calls those routes make are supported; anything else throws.
import type { PGlite } from "@electric-sql/pglite";

const ident = (s: string) => `"${s.replace(/"/g, "")}"`;
// `payload->>title` is the one JSON path the routes filter on.
const column = (s: string) => s.includes("->>")
  ? s.replace(/^(\w+)->>(\w+)$/, `"$1"->>'$2'`) : ident(s);

export function fakeSupabase(db: PGlite) {
  const run = async (sql: string, params: unknown[]) => {
    try {
      return { data: (await db.query<any>(sql, params)).rows, error: null as any };
    } catch (e: any) {
      return { data: null, error: { code: e.code, message: e.message } };
    }
  };
  function from(table: string) {
    const params: unknown[] = [];
    const where: string[] = [];
    const bind = (v: unknown) => `$${params.push(v)}`;
    let verb = "select";
    let values: Record<string, unknown> = {};
    let conflict = "";
    let cols = "";
    let tail = "";
    const exec = async () => {
      const keys = Object.keys(values);
      const filter = where.length ? ` where ${where.join(" and ")}` : "";
      let sql: string;
      if (verb === "select") sql = `select ${cols || "*"} from ${ident(table)}${filter}${tail}`;
      else if (verb === "delete") sql = `delete from ${ident(table)}${filter}`;
      else if (verb === "update") {
        sql = `update ${ident(table)} set ${keys.map((k) => `${ident(k)} = ${bind(values[k])}`).join(", ")}${filter}`;
      } else {
        sql = `insert into ${ident(table)} (${keys.map(ident).join(", ")}) values (${keys.map((k) => bind(values[k])).join(", ")})${conflict}`;
      }
      if (verb !== "select" && cols) sql += ` returning ${cols}`;
      return run(sql, params);
    };
    const q: any = {
      // Embedded resources (member:members!inner(...)) and filters on them are
      // the session check's business, not these routes'.
      select: (s: string) => {
        cols = s.replace(/,?\s*[\w:]+!inner\([^)]*\)/g, "").split(",").map((c) => ident(c.trim())).join(", ");
        return q;
      },
      insert: (v: any) => { verb = "insert"; values = v; return q; },
      upsert: (v: any, o: any) => {
        verb = "insert"; values = v;
        conflict = ` on conflict (${o.onConflict}) do update set ${Object.keys(v).map((k) => `${ident(k)} = excluded.${ident(k)}`).join(", ")}`;
        return q;
      },
      update: (v: any) => { verb = "update"; values = v; return q; },
      delete: () => { verb = "delete"; return q; },
      eq: (c: string, v: unknown) => { if (!c.includes(".")) where.push(`${column(c)} = ${bind(v)}`); return q; },
      is: (c: string, v: null) => { if (!c.includes(".")) where.push(`${column(c)} is ${v}`); return q; },
      not: (c: string, op: string, v: null) => {
        if (op !== "is" || v !== null) throw new Error("unsupported not()");
        where.push(`${column(c)} is not null`); return q;
      },
      order: (c: string, o: any = {}) => { tail += `${tail ? "," : " order by"} ${ident(c)} ${o.ascending === false ? "desc" : "asc"}`; return q; },
      limit: (n: number) => { tail += ` limit ${n}`; return q; },
      maybeSingle: async () => { const r = await exec(); return { data: r.data?.[0] ?? null, error: r.error }; },
      single: async () => { const r = await exec(); return { data: r.data?.[0] ?? null, error: r.error }; },
      then: (ok: any, bad: any) => exec().then(ok, bad),
    };
    return q;
  }
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const keys = Object.keys(args);
    const r = await run(`select ${ident(fn)}(${keys.map((k, i) => `${ident(k)} => $${i + 1}`).join(", ")}) as v`, Object.values(args));
    return { data: r.data?.[0]?.v ?? null, error: r.error };
  };
  return { from, rpc };
}
