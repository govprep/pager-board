// The SQL backend for the push tests: the real schema and functions in an
// in-process Postgres (test/pglite.ts), with just enough of a PostgREST-shaped
// client over it for the push code to run unmodified. Every call is one round
// trip, so two concurrent runs interleave between statements as they would live.
//
// PGlite needs more memory than the production host can spare: CI only.

import type { PGlite } from "@electric-sql/pglite";
import type { SupabaseClient } from "@supabase/supabase-js";
import { matchToDb, type Row, type TestDb } from "../feeder/push-testkit";
import { makeTestDb } from "./pglite";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Result = { data: any; error: { message: string; code?: string } | null };

const EMBED = `
  (select jsonb_build_object('revoked_at', d.revoked_at, 'members',
     (select jsonb_build_object('revoked_at', m.revoked_at, 'label', m.label) from members m where m.id = d.member_id))
   from member_devices d where d.id = t.device_id) as member_devices`;

class Query implements PromiseLike<Result> {
  private where: string[] = [];
  private params: any[] = [];
  private tail = "";
  private orders: string[] = [];
  private op: "select" | "upsert" | "update" | "delete" = "select";
  private payload: any;
  private conflict = "";
  private ignore = false;
  private embed = false;
  private returning = false;

  constructor(private pg: PGlite, private table: string, private hook: (what: string) => Promise<void> | void) {}

  private p(v: any) { this.params.push(v); return `$${this.params.length}`; }
  private col(name: string) {
    if (name === "member_devices.revoked_at") return "(select d.revoked_at from member_devices d where d.id = t.device_id)";
    if (name === "member_devices.members.revoked_at") {
      return "(select m.revoked_at from member_devices d join members m on m.id = d.member_id where d.id = t.device_id)";
    }
    return `t."${name}"`;
  }

  select(cols = "*") {
    if (this.op !== "select") { this.returning = true; return this; }
    this.embed = cols.includes("member_devices");
    if (cols.includes("member_devices!inner")) this.where.push("t.device_id is not null");
    // Selecting a column that doesn't exist must fail here as it would live.
    this.cols = cols === "*" || cols.startsWith("*,") ? "t.*" : cols.replace(/member_devices.*$/, "").split(",")
      .map((c) => c.trim()).filter(Boolean).map((c) => `t."${c}"`).join(", ");
    return this;
  }
  private cols = "t.*";
  upsert(rows: any, o: { onConflict: string; ignoreDuplicates?: boolean }) {
    this.op = "upsert"; this.payload = Array.isArray(rows) ? rows : [rows];
    this.conflict = o.onConflict; this.ignore = !!o.ignoreDuplicates; return this;
  }
  update(patch: any) { this.op = "update"; this.payload = patch; return this; }
  delete() { this.op = "delete"; return this; }
  eq(c: string, v: any) { this.where.push(`${this.col(c)} = ${this.p(v)}`); return this; }
  in(c: string, v: any[]) { this.where.push(`${this.col(c)}::text = any(${this.p(v.map(String))}::text[])`); return this; }
  is(c: string, _null: null) { this.where.push(`${this.col(c)} is null`); return this; }
  lt(c: string, v: any) { this.where.push(`${this.col(c)} < ${this.p(v)}`); return this; }
  gte(c: string, v: any) { this.where.push(`${this.col(c)} >= ${this.p(v)}`); return this; }
  order(c: string, o?: { ascending?: boolean }) { this.orders.push(`t."${c}"${o?.ascending === false ? " desc" : ""}`); return this; }
  range(from: number, to: number) { this.tail = ` limit ${to - from + 1} offset ${from}`; return this; }

  then<A, B>(ok?: any, bad?: any): PromiseLike<A | B> { return this.run().then(ok, bad); }

  private async run(): Promise<Result> {
    try {
      await this.hook(`${this.op} ${this.table}`);
      const where = this.where.length ? ` where ${this.where.join(" and ")}` : "";
      const names = (r: Row) => Object.keys(r).map((k) => `"${k}"`).join(", ");
      let sql: string;
      if (this.op === "select") {
        const order = this.orders.length ? ` order by ${this.orders.join(", ")}` : "";
        sql = `select ${this.cols}${this.embed ? `, ${EMBED}` : ""} from ${this.table} t${where}${order}${this.tail}`;
      } else if (this.op === "delete") {
        sql = `delete from ${this.table} t${where} returning t.*`;
      } else if (this.op === "update") {
        const set = names(this.payload);
        sql = `update ${this.table} t set (${set}) = (select ${set} from jsonb_populate_record(null::${this.table}, ${this.p(JSON.stringify(this.payload))}::jsonb))${where} returning t.*`;
      } else {
        const cols = names(this.payload[0]);
        const action = this.ignore ? "do nothing"
          : `do update set ${Object.keys(this.payload[0]).map((k) => `"${k}" = excluded."${k}"`).join(", ")}`;
        sql = `insert into ${this.table} as t (${cols}) select ${cols} from jsonb_populate_recordset(null::${this.table}, ${this.p(JSON.stringify(this.payload))}::jsonb) on conflict (${this.conflict}) ${action} returning t.*`;
      }
      // Through jsonb, so timestamps come back as strings as they do over HTTP.
      const res = await this.pg.query<{ rows: Row[] }>(
        `with q as (${sql}) select coalesce(jsonb_agg(to_jsonb(q)), '[]') as rows from q`, this.params);
      return { data: this.op === "select" || this.returning ? res.rows[0].rows : null, error: null };
    } catch (err) {
      return { data: null, error: { message: (err as Error).message, code: (err as any).code } };
    }
  }
}

export async function makeSqlDb(): Promise<TestDb> {
  const pg = await makeTestDb();
  const service = () => {};
  const table = (name: string) => new Query(pg, name, service);
  const must = async (q: PromiseLike<Result>) => {
    const { data, error } = await q;
    if (error) throw new Error(error.message);
    return data;
  };
  const filtered = (q: Query, match: Row) => {
    for (const [c, v] of Object.entries(match)) q = v === null ? q.is(c, null) : q.eq(c, v);
    return q;
  };
  return matchToDb({
    client: (hook = () => {}) => ({
      from: (name: string) => new Query(pg, name, hook),
      rpc: async (fn: string, args: Row = {}): Promise<Result> => {
        try {
          await hook(`rpc ${fn}`);
          const names = Object.keys(args);
          const res = await pg.query<any>(
            `select to_jsonb(q) as row from ${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(", ")}) q`,
            names.map((n) => args[n]));
          return { data: res.rows.map((r) => r.row), error: null };
        } catch (err) {
          return { data: null, error: { message: (err as Error).message } };
        }
      },
    }) as unknown as SupabaseClient,
    rows: (name, match = {}) => must(filtered(table(name).select(), match).order(ORDER[name])),
    insert: async (name, row) => {
      const cols = Object.keys(row);
      const res = await pg.query<any>(
        `insert into ${name} as t (${cols.join(", ")}) select ${cols.join(", ")} from jsonb_populate_record(null::${name}, $1::jsonb) returning to_jsonb(t) as row`,
        [JSON.stringify(row)]);
      return res.rows[0].row;
    },
    update: async (name, match, patch) => { await must(filtered(table(name).update(patch), match)); },
    remove: async (name, match) => { await must(filtered(table(name).delete(), match)); },
    reset: async () => { await pg.exec("truncate members, incidents, push_subscriptions, push_deliveries, incident_subscriptions cascade"); },
    close: () => pg.close(),
  });
}

const ORDER: Record<string, string> = {
  members: "id", member_devices: "id", push_subscriptions: "endpoint",
  incident_subscriptions: "endpoint", incidents: "id", push_deliveries: "id",
};
