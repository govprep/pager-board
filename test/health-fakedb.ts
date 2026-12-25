import type { SupabaseClient } from "@supabase/supabase-js";

type Row = Record<string, any>;

/**
 * An in-memory stand-in for the few supabase-js calls the health code makes, for
 * tests that must run without a database. test/health-db.sql.test.ts covers the
 * same ground with real SQL.
 */
export function fakeDb() {
  const tables: Record<string, Row[]> = {
    feeder_health: [], push_deliveries: [], push_subscriptions: [], member_devices: [], members: [],
  };
  function from(name: string) {
    let rows = [...tables[name]];
    let limit = Infinity;
    let head = false;
    const keep = (f: (r: Row) => boolean) => { rows = rows.filter(f); return q; };
    const q = {
      select(_cols = "*", o: { head?: boolean } = {}) { head = !!o.head; return q; },
      eq: (c: string, v: unknown) => keep((r) => r[c] === v),
      is: (c: string, v: null) => keep((r) => (r[c] ?? null) === v),
      in: (c: string, vs: unknown[]) => keep((r) => vs.includes(r[c])),
      gt: (c: string, v: any) => keep((r) => r[c] > v),
      gte: (c: string, v: any) => keep((r) => r[c] >= v),
      lte: (c: string, v: any) => keep((r) => r[c] <= v),
      order(c: string, o: { ascending?: boolean } = {}) {
        rows.sort((a, b) => (a[c] < b[c] ? -1 : a[c] > b[c] ? 1 : 0) * (o.ascending === false ? -1 : 1));
        return q;
      },
      limit(n: number) { limit = n; return q; },
      upsert(add: Row[], o: { onConflict: string; ignoreDuplicates?: boolean }) {
        rows = [];
        for (const r of add) {
          const old = tables[name].find((t) => o.onConflict.split(",").every((k) => t[k] === r[k]));
          if (old && o.ignoreDuplicates) continue;
          if (old) Object.assign(old, structuredClone(r));
          else tables[name].push({ created_at: new Date().toISOString(), status: "pending", attempts: 0, ...structuredClone(r) });
          rows.push(r);
        }
        return q;
      },
      then(ok: (v: unknown) => unknown, bad?: (e: unknown) => unknown) {
        return Promise.resolve({ data: head ? null : rows.slice(0, limit), count: rows.length, error: null }).then(ok, bad);
      },
    };
    return q;
  }
  return { db: { from } as unknown as SupabaseClient, tables };
}
