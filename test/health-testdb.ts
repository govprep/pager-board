import type { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * Just enough of supabase-js, run as real SQL against the PGlite schema, for the
 * health tests. Test support only. Anything unsupported is a plain TypeError.
 */
export function supabaseOver(pg: PGlite): SupabaseClient {
  const wire = (row: Record<string, unknown>) =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date ? v.toISOString() : v]));

  function from(table: string) {
    const params: unknown[] = [];
    const where: string[] = [];
    let cols = "*";
    let wantCount = false;
    let head = false;
    let order = "";
    let limit = "";
    let write: (() => string) | null = null;
    const bind = (v: unknown) => {
      params.push(v !== null && typeof v === "object" && !Array.isArray(v) ? JSON.stringify(v) : v);
      return `$${params.length}`;
    };
    const cmp = (op: string) => (col: string, v: unknown) => {
      where.push(`${col} ${op} ${bind(v)}`);
      return q;
    };
    const q = {
      select(c = "*", o: { count?: string; head?: boolean } = {}) {
        cols = c; wantCount = !!o.count; head = !!o.head;
        return q;
      },
      eq: cmp("="), gt: cmp(">"), gte: cmp(">="), lt: cmp("<"), lte: cmp("<="),
      is(col: string, v: null) { where.push(`${col} is ${v}`); return q; },
      in(col: string, vs: unknown[]) {
        where.push(vs.length ? `${col} in (${vs.map(bind).join(",")})` : "false");
        return q;
      },
      order(col: string, o: { ascending?: boolean } = {}) {
        order = ` order by ${col} ${o.ascending === false ? "desc" : "asc"}`;
        return q;
      },
      limit(n: number) { limit = ` limit ${n}`; return q; },
      upsert(rows: Record<string, unknown>[], o: { onConflict: string; ignoreDuplicates?: boolean }) {
        write = () => {
          const keys = Object.keys(rows[0]);
          const values = rows.map((r) => `(${keys.map((k) => bind(r[k])).join(",")})`).join(",");
          const action = o.ignoreDuplicates
            ? "do nothing"
            : `do update set ${keys.map((k) => `${k}=excluded.${k}`).join(",")}`;
          return `insert into ${table}(${keys.join(",")}) values ${values} on conflict (${o.onConflict}) ${action} returning ${cols}`;
        };
        return q;
      },
      async run() {
        try {
          if (write) return { data: (await pg.query<any>(write(), params)).rows.map(wire), error: null };
          const filter = where.length ? ` where ${where.join(" and ")}` : "";
          const count = wantCount
            ? (await pg.query<any>(`select count(*)::int n from ${table}${filter}`, params)).rows[0].n
            : null;
          const data = head ? null
            : (await pg.query<any>(`select ${cols} from ${table}${filter}${order}${limit}`, params)).rows.map(wire);
          return { data, count, error: null };
        } catch (e) {
          return { data: null, count: null, error: { message: (e as Error).message } };
        }
      },
      then(ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) { return q.run().then(ok, bad); },
    };
    return q;
  }
  return { from } as unknown as SupabaseClient;
}
