// Test helper for the push code: an in-memory stand-in for the database (no
// PGlite, so it runs anywhere) and for the push services. The same scenarios run
// against real Postgres in CI (test/push*.sql.test.ts), which is what keeps this
// fake honest.

import type { SupabaseClient } from "@supabase/supabase-js";
import webpush from "web-push";
import { parsePagerMessage } from "../lib/parser";

// Real VAPID keys: setVapidDetails validates them. Set before configure() runs.
const keys = webpush.generateVAPIDKeys();
process.env.VAPID_PUBLIC_KEY = keys.publicKey;
process.env.VAPID_PRIVATE_KEY = keys.privateKey;
process.env.VAPID_SUBJECT = "mailto:test@example.com";
delete process.env.BOARD_URL;
delete process.env.PUSH_MAX_AGE_MIN;
delete process.env.ANTHROPIC_API_KEY;

/* eslint-disable @typescript-eslint/no-explicit-any */
export type Row = Record<string, any>;
type Result = { data: any; error: { message: string; code?: string } | null };
type Hook = (what: string) => Promise<void> | void;

export interface Backend {
  /** A client of its own: two of these behave as two processes on one database. */
  client(hook?: Hook): SupabaseClient;
  rows(table: string, match?: Row): Promise<Row[]>;
  insert(table: string, row: Row): Promise<Row>;
  update(table: string, match: Row, patch: Row): Promise<void>;
  remove(table: string, match: Row): Promise<void>;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export interface TestDb extends Backend {
  /** Enrols a member with one device and one subscription; returns the device id. */
  device(name: string, prefs?: Row): Promise<string>;
  page(raw: string, extra?: Row): Promise<{ id: string; incident_no: string }>;
  /** [device name, kind, status], in the order queued. */
  ledger(): Promise<string[][]>;
}

export function matchToDb(b: Backend): TestDb {
  return {
    ...b,
    device: async (name, prefs = {}) => {
      const m = await b.insert("members", { label: name, code: name });
      const d = await b.insert("member_devices", { member_id: m.id, token_hash: name });
      await b.insert("push_subscriptions", {
        endpoint: `https://fcm.googleapis.com/${name}`, p256dh: keys.publicKey,
        auth: Buffer.alloc(16).toString("base64url"), device_id: d.id, ...prefs,
      });
      return d.id;
    },
    // The write the feeder makes: upsert on id, leaving pushed_at as it was.
    page: async (raw, extra = {}) => {
      const inc = parsePagerMessage(raw, new Date().toISOString())!;
      const row = {
        id: inc.id, incident_no: inc.incidentNo, type: inc.type, unit: inc.unit, location: inc.location,
        coords: inc.coords, received_at: inc.receivedAt, raw: inc.raw, ...extra,
      };
      const { error } = await b.client().from("incidents").upsert(row, { onConflict: "id" });
      if (error) throw new Error(error.message);
      return { id: row.id, incident_no: row.incident_no };
    },
    ledger: async () => {
      const members = new Map((await b.rows("members")).map((m) => [m.id, m.label]));
      const names = new Map((await b.rows("member_devices")).map((d) => [d.id, members.get(d.member_id)]));
      return (await b.rows("push_deliveries")).map((r) => [names.get(r.device_id), r.kind, r.status]);
    },
  };
}

// ── The in-memory database ──────────────────────────────────────────────────

const now = () => new Date().toISOString();
let ids = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`;

// Every column the schema defines that the push code touches, with its default.
// Reading, filtering or writing any other is an error, as it would be live.
const SHAPES: Record<string, () => Row> = {
  members: () => ({ id: uuid(), label: "", code: null, revoked_at: null }),
  member_devices: () => ({ id: uuid(), member_id: null, token_hash: null, revoked_at: null }),
  incidents: () => ({
    id: null, incident_no: "", type: "", unit: "", location: "", coords: null, fields: {}, received_at: now(), raw: "",
    slacked_at: null, pushed_at: null, stopped_at: null, primary_fbi: null, secondary_fbi: null, fbi_station: null,
    fbi_distance_km: null, fbi_observed_at: null, fbi_computed_at: null, fbi_observation: null,
  }),
  push_subscriptions: () => ({
    endpoint: null, p256dh: null, auth: null, created_at: now(), alert_all: true, lgas: [], stations: [],
    fire_digest: false, device_key: null, prefs_set_at: null, device_id: null, last_success_at: null,
    last_failure_at: null, last_error: null, quiet_start: null, quiet_end: null,
  }),
  incident_subscriptions: () => ({ incident_no: null, endpoint: null, created_at: now() }),
  push_deliveries: () => ({
    id: ++ids, device_id: null, group_key: null, kind: null, dedupe_key: null, payload: {}, status: "pending",
    attempts: 0, next_attempt_at: now(), expires_at: null, created_at: now(), sent_at: null, last_status: null, last_error: null,
  }),
};
const KEYS: Record<string, string[]> = {
  members: ["id"], member_devices: ["id"], incidents: ["id"], push_subscriptions: ["endpoint"],
  incident_subscriptions: ["incident_no", "endpoint"], push_deliveries: ["device_id", "dedupe_key"],
};
/** child table → [column, parent table, parent column]; all are ON DELETE CASCADE. */
const PARENTS: Record<string, [string, string, string]> = {
  member_devices: ["member_id", "members", "id"],
  push_subscriptions: ["device_id", "member_devices", "id"],
  incident_subscriptions: ["endpoint", "push_subscriptions", "endpoint"],
  push_deliveries: ["device_id", "member_devices", "id"],
};

class Store {
  tables: Record<string, Row[]> = Object.fromEntries(Object.keys(SHAPES).map((t) => [t, []]));

  check(table: string, columns: string[]) {
    const shape = SHAPES[table]?.();
    if (!shape) throw new Error(`relation "${table}" does not exist`);
    for (const c of columns) if (!(c in shape)) throw new Error(`column ${table}.${c} does not exist`);
  }

  /** One INSERT statement: every row goes in, or an error and none do. */
  insert(table: string, rows: Row[], onConflict?: "ignore" | "update"): Row[] {
    const before = this.tables[table];
    const after = before.map((r) => ({ ...r }));
    const touched: Row[] = [];
    for (const input of rows) {
      this.check(table, Object.keys(input));
      const row = structuredClone({ ...SHAPES[table](), ...input });
      if (table === "push_deliveries") {
        if (!["new", "update", "broadcast", "test"].includes(row.kind)) throw new Error("violates check constraint push_deliveries_kind_check");
        if (!row.expires_at || !row.group_key || !row.dedupe_key) throw new Error("violates not-null constraint");
      }
      const parent = PARENTS[table];
      if (parent && row[parent[0]] != null && !this.tables[parent[1]].some((p) => p[parent[2]] === row[parent[0]])) {
        throw new Error(`insert on table "${table}" violates foreign key constraint`);
      }
      const clash = after.find((r) => KEYS[table].every((k) => r[k] === row[k]));
      if (!clash) { after.push(row); touched.push(row); }
      else if (onConflict === "update") { Object.assign(clash, structuredClone(input)); touched.push(clash); }
      else if (!onConflict) throw new Error("duplicate key value violates unique constraint");
    }
    this.tables[table] = after;
    return touched;
  }

  remove(table: string, doomed: Row[]) {
    this.tables[table] = this.tables[table].filter((r) => !doomed.includes(r));
    for (const [child, [col, parent, key]] of Object.entries(PARENTS)) {
      if (parent !== table) continue;
      const gone = new Set(doomed.map((r) => r[key]));
      const orphans = this.tables[child].filter((r) => gone.has(r[col]));
      if (orphans.length) this.remove(child, orphans);
    }
  }

  // The two functions below mirror the migration's SQL. Neither awaits, so each
  // is atomic against other "processes", as FOR UPDATE SKIP LOCKED makes it.
  claim(limit: number, leaseSeconds: number): Row[] {
    const at = Date.now();
    const due = this.tables.push_deliveries
      .filter((r) => r.status === "pending" && Date.parse(r.next_attempt_at) <= at && Date.parse(r.expires_at) > at)
      .sort((a, b) => Date.parse(a.next_attempt_at) - Date.parse(b.next_attempt_at) || a.id - b.id)
      .slice(0, Math.min(Math.max(limit, 1), 500));
    for (const r of due) {
      r.attempts++;
      r.next_attempt_at = new Date(at + leaseSeconds * 1000).toISOString();
    }
    return due;
  }

  seed() {
    if (this.tables.push_deliveries.some((d) => d.kind === "new" || d.kind === "update")) return;
    const jobs = new Map<string, string>();
    for (const i of this.tables.incidents) {
      if (!i.pushed_at || !i.incident_no || Date.parse(i.received_at) <= Date.now() - 86_400_000) continue;
      const held = jobs.get(i.incident_no);
      if (!held || i.pushed_at < held) jobs.set(i.incident_no, i.pushed_at);
    }
    for (const [no, pushedAt] of jobs) {
      for (const s of this.tables.push_subscriptions) {
        if (!s.device_id) continue;
        const follows = this.tables.incident_subscriptions.some((f) => f.endpoint === s.endpoint && f.incident_no === no);
        if (!s.alert_all && !follows) continue;
        this.insert("push_deliveries", [{
          device_id: s.device_id, group_key: no, kind: "new", dedupe_key: `new:${no}`, status: "sent", expires_at: now(), sent_at: pushedAt,
        }], "ignore");
      }
    }
  }
}

/** The PostgREST verbs the push code uses. One await per call, like a round trip. */
class MemoryQuery implements PromiseLike<Result> {
  private filters: Array<(r: Row) => boolean> = [];
  private orders: string[] = [];
  private window: [number, number] | null = null;
  private op: "select" | "upsert" | "update" | "delete" = "select";
  private payload: any;
  private ignore = false;
  private returning = false;
  private cols: string[] | null = null;
  private embed = false;
  private columns: string[] = [];
  private conflict = "";

  constructor(private store: Store, private table: string, private hook: Hook) {}

  private device(r: Row) { return this.store.tables.member_devices.find((d) => d.id === r.device_id); }
  private value(r: Row, col: string) {
    const d = this.device(r);
    if (col === "member_devices.revoked_at") return d?.revoked_at;
    if (col === "member_devices.members.revoked_at") return this.store.tables.members.find((m) => m.id === d?.member_id)?.revoked_at;
    return r[col];
  }
  private when(col: string, test: (v: any) => boolean) {
    if (!col.includes(".")) this.columns.push(col);
    this.filters.push((r) => test(this.value(r, col)));
    return this;
  }

  select(cols = "*") {
    if (this.op !== "select") { this.returning = true; return this; }
    this.embed = cols.includes("member_devices");
    if (cols.includes("member_devices!inner")) this.filters.push((r) => !!this.device(r));
    if (!cols.startsWith("*")) {
      this.cols = cols.replace(/member_devices.*$/, "").split(",").map((c) => c.trim()).filter(Boolean);
      this.columns.push(...this.cols);
    }
    return this;
  }
  upsert(rows: any, o: { onConflict: string; ignoreDuplicates?: boolean }) {
    this.op = "upsert"; this.payload = [rows].flat(); this.conflict = o.onConflict; this.ignore = !!o.ignoreDuplicates; return this;
  }
  update(patch: any) { this.op = "update"; this.payload = patch; this.columns.push(...Object.keys(patch)); return this; }
  delete() { this.op = "delete"; return this; }
  eq(c: string, v: any) { return this.when(c, (x) => x != null && x === v); }
  in(c: string, v: any[]) { return this.when(c, (x) => v.includes(x)); }
  not(c: string, _is: "is", _null: null) { return this.when(c, (x) => x != null); }
  is(c: string, _null: null) { return this.when(c, (x) => x == null); }
  lt(c: string, v: string) { return this.when(c, (x) => x != null && Date.parse(x) < Date.parse(v)); }
  gte(c: string, v: string) { return this.when(c, (x) => x != null && Date.parse(x) >= Date.parse(v)); }
  order(c: string) { this.orders.push(c); this.columns.push(c); return this; }
  range(from: number, to: number) { this.window = [from, to]; return this; }

  then<A, B>(ok?: any, bad?: any): PromiseLike<A | B> { return this.run().then(ok, bad); }

  private async run(): Promise<Result> {
    try {
      await new Promise((r) => setImmediate(r));
      await this.hook(`${this.op} ${this.table}`);
      this.store.check(this.table, this.columns);
      const hits = () => this.store.tables[this.table].filter((r) => this.filters.every((f) => f(r)));
      let out: Row[];
      if (this.op === "upsert") {
        if (this.conflict !== KEYS[this.table].join(",")) throw new Error("no unique constraint matching the ON CONFLICT specification");
        out = this.store.insert(this.table, this.payload, this.ignore ? "ignore" : "update");
      } else if (this.op === "update") {
        out = hits();
        for (const r of out) Object.assign(r, structuredClone(this.payload));
      } else if (this.op === "delete") {
        out = hits();
        this.store.remove(this.table, out);
      } else {
        out = hits().sort((a, b) => {
          for (const c of this.orders) if (a[c] !== b[c]) return a[c] < b[c] ? -1 : 1;
          return 0;
        });
        // Supabase's cap: rows past the thousandth are dropped without a word.
        const [from, to] = this.window ?? [0, 999];
        out = out.slice(from, Math.min(to + 1, from + 1000)).map((r) => this.project(r));
      }
      return { data: this.op === "select" || this.returning ? structuredClone(out) : null, error: null };
    } catch (err) {
      return { data: null, error: { message: (err as Error).message } };
    }
  }

  private project(r: Row): Row {
    const out: Row = this.cols ? Object.fromEntries(this.cols.map((c) => [c, r[c]])) : { ...r };
    if (this.embed) {
      const d = this.device(r);
      const m = this.store.tables.members.find((x) => x.id === d?.member_id);
      out.member_devices = d ? { revoked_at: d.revoked_at, members: m && { label: m.label, revoked_at: m.revoked_at } } : null;
    }
    return out;
  }
}

export async function makeMemoryDb(): Promise<TestDb> {
  const store = new Store();
  const pick = (table: string, match: Row) => {
    store.check(table, Object.keys(match));
    return store.tables[table].filter((r) => Object.entries(match).every(([k, v]) => (r[k] ?? null) === v));
  };
  return matchToDb({
    client: (hook = () => {}) => ({
      from: (table: string) => new MemoryQuery(store, table, hook),
      rpc: async (fn: string, args: Row = {}): Promise<Result> => {
        try {
          await new Promise((r) => setImmediate(r));
          await hook(`rpc ${fn}`);
          if (fn === "claim_push_deliveries") return { data: structuredClone(store.claim(args.p_limit, args.p_lease_seconds)), error: null };
          if (fn === "seed_push_deliveries") { store.seed(); return { data: null, error: null }; }
          throw new Error(`function ${fn} does not exist`);
        } catch (err) {
          return { data: null, error: { message: (err as Error).message } };
        }
      },
    }) as unknown as SupabaseClient,
    rows: async (table, match = {}) => structuredClone(pick(table, match)
      .sort((a, b) => { const k = "id" in a ? "id" : "endpoint"; return a[k] < b[k] ? -1 : 1; })),
    insert: async (table, row) => structuredClone(store.insert(table, [row])[0]),
    update: async (table, match, patch) => { for (const r of pick(table, match)) Object.assign(r, patch); },
    remove: async (table, match) => store.remove(table, pick(table, match)),
    reset: async () => { for (const t of Object.keys(store.tables)) store.tables[t] = []; },
    close: async () => {},
  });
}

// ── The push services ───────────────────────────────────────────────────────

export interface Sent {
  to: string; // the endpoint's last path segment: the device name, by default
  title: string;
  body: string;
  url: string;
  tag: string;
  options: Row;
}

/**
 * Stand in for the push services. `reply` decides each send: return a promise to
 * hold it open, or throw what web-push throws. Only accepted sends are listed.
 */
export function captureSends(reply: (to: string, nth: number) => unknown = () => {}): Sent[] {
  const sent: Sent[] = [];
  const tries = new Map<string, number>();
  (webpush as any).sendNotification = async (sub: any, payload: string, options: Row) => {
    const to = sub.endpoint.split("/").pop();
    tries.set(to, (tries.get(to) ?? 0) + 1);
    // Runs web-push's own option checks (topic length, urgency) and encryption.
    webpush.generateRequestDetails(sub, payload, options);
    await reply(to, tries.get(to)!);
    sent.push({ to, ...JSON.parse(payload), options });
    return { statusCode: 201, body: "", headers: {} };
  };
  return sent;
}

/** What web-push rejects with when a service answers with an error. */
export function httpError(statusCode: number, headers: Row = {}): Error {
  return Object.assign(new Error("Received unexpected response code"), { statusCode, headers, body: "" });
}
