// A stand-in Supabase for the browser tests: the real schema in an in-process
// Postgres (test/pglite.ts), behind just enough of PostgREST and Realtime for
// supabase-js to talk to.
//
// Real SQL rather than canned replies, because the app's queries and functions
// are what change. A canned reply keeps passing after a query stops matching.
//
// It has no authentication and a raw SQL endpoint, so it only ever listens on
// loopback and only ever holds what a test put there.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import type { PGlite } from "@electric-sql/pglite";
import { WebSocketServer, type WebSocket } from "ws";
import { makeTestDb } from "../../test/pglite";

const RESERVED = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"]);

type ForeignKey = { child: string; column: string; parent: string; target: string };
type Column = { kind: "column"; name: string; alias: string };
type Embed = { kind: "embed"; table: string; alias: string; inner: boolean; items: SelectItem[] };
type SelectItem = Column | Embed;
type Filters = { own: string[]; embedded: Map<string, string[]> };

let db: PGlite;
let foreignKeys: ForeignKey[] = [];
let tables: string[] = [];

class Unsupported extends Error {}

function ident(name: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Unsupported(`identifier ${name}`);
  return `"${name}"`;
}
const literal = (value: string) => `'${value.replace(/'/g, "''")}'`;

/** Split on commas that aren't inside brackets or quotes. */
function splitTop(text: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quoted = false;
  let current = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted && c === "\\") { current += c + (text[++i] ?? ""); continue; }
    if (c === '"') quoted = !quoted;
    if (!quoted && c === "(") depth++;
    if (!quoted && c === ")") depth--;
    if (!quoted && depth === 0 && c === ",") { parts.push(current); current = ""; continue; }
    current += c;
  }
  if (current) parts.push(current);
  return parts;
}

const unquote = (value: string) =>
  /^".*"$/s.test(value) ? value.slice(1, -1).replace(/\\(.)/g, "$1") : value;

function parseSelect(text: string): SelectItem[] {
  return splitTop(text.replace(/\s+/g, "")).map((part) => {
    const embed = part.match(/^(?:([a-z_0-9]+):)?([a-z_]+)((?:![a-z_]+)*)\((.*)\)$/s);
    if (embed) {
      return {
        kind: "embed", alias: embed[1] ?? embed[2], table: embed[2],
        inner: embed[3].includes("!inner"), items: parseSelect(embed[4] || "*"),
      };
    }
    const [alias, name] = part.includes(":") ? part.split(":") : [part, part];
    return { kind: "column", alias, name };
  });
}

/** How `outer` and an embedded table join, and whether it embeds as one row or many. */
function relation(outer: string, inner: string, outerAlias: string, innerAlias: string) {
  const up = foreignKeys.find((fk) => fk.child === outer && fk.parent === inner);
  if (up) return { many: false, on: `${innerAlias}.${ident(up.target)} = ${outerAlias}.${ident(up.column)}` };
  const down = foreignKeys.find((fk) => fk.child === inner && fk.parent === outer);
  if (down) return { many: true, on: `${innerAlias}.${ident(down.column)} = ${outerAlias}.${ident(down.target)}` };
  throw new Unsupported(`no relationship between ${outer} and ${inner}`);
}

let aliases = 0;

function objectFor(table: string, alias: string, items: SelectItem[], filters: Filters): string {
  const parts = items.map((item) => {
    if (item.kind === "column") {
      return item.name === "*"
        ? `to_jsonb(${alias})`
        : `jsonb_build_object(${literal(item.alias)}, ${alias}.${ident(item.name)})`;
    }
    const inner = `e${++aliases}`;
    const { many, on } = relation(table, item.table, alias, inner);
    const conditions = [on, ...(filters.embedded.get(item.alias) ?? []).map((sql) => sql.replaceAll("$T", inner))];
    // Filters on an embed inside an embed aren't used by the app.
    const body = objectFor(item.table, inner, item.items, { own: [], embedded: new Map() });
    const from = `from public.${ident(item.table)} ${inner} where ${conditions.join(" and ")}`;
    return `jsonb_build_object(${literal(item.alias)}, (select ${
      many ? `coalesce(jsonb_agg(${body}), '[]'::jsonb)` : body
    } ${from}))`;
  });
  return parts.join(" || ") || "'{}'::jsonb";
}

/** A column to filter on, or the one JSON form the app uses: `column->>key`. */
function filterTarget(column: string): string {
  const json = column.match(/^([a-z_][a-z0-9_]*)->>([a-z_][a-z0-9_]*)$/);
  return json ? `$T.${ident(json[1])}->>${literal(json[2])}` : `$T.${ident(column)}`;
}

/** `col.op.value`, with `$T` standing for whichever alias it ends up on. */
function condition(column: string, expression: string): string {
  const negated = expression.startsWith("not.");
  const text = negated ? expression.slice(4) : expression;
  const dot = text.indexOf(".");
  const op = text.slice(0, dot);
  const raw = text.slice(dot + 1);
  const target = `(${filterTarget(column)})`;
  const compare: Record<string, string> = { eq: "=", neq: "<>", gt: ">", gte: ">=", lt: "<", lte: "<=", like: "like", ilike: "ilike" };
  let sql: string;
  if (op === "is") {
    if (!/^(null|true|false)$/i.test(raw)) throw new Unsupported(`is.${raw}`);
    sql = `${target} is ${raw}`;
  } else if (op === "in") {
    const values = splitTop(raw.slice(1, -1)).map((value) => literal(unquote(value)));
    sql = values.length ? `${target} in (${values.join(", ")})` : "false";
  } else if (op in compare) {
    sql = `${target} ${compare[op]} ${literal(unquote(raw))}`;
  } else throw new Unsupported(`operator ${op}`);
  return negated ? `not (${sql})` : sql;
}

function logic(joiner: string, text: string): string {
  const parts = splitTop(text).map((part) => {
    const group = part.match(/^(not\.)?(and|or)\((.*)\)$/s);
    if (group) return `${group[1] ? "not " : ""}${logic(group[2], group[3])}`;
    const dot = part.indexOf(".");
    return condition(part.slice(0, dot), part.slice(dot + 1));
  });
  return `(${parts.join(` ${joiner} `)})`;
}

function parseFilters(params: URLSearchParams): Filters {
  const filters: Filters = { own: [], embedded: new Map() };
  for (const [key, value] of params) {
    if (RESERVED.has(key) || /\.(order|limit|offset)$/.test(key)) continue;
    if (key === "or" || key === "and") { filters.own.push(logic(key, value.slice(1, -1))); continue; }
    const [first, second] = key.split(".");
    if (!second) { filters.own.push(condition(first, value)); continue; }
    filters.embedded.set(first, [...(filters.embedded.get(first) ?? []), condition(second, value)]);
  }
  return filters;
}

function whereFor(table: string, alias: string, items: SelectItem[], filters: Filters): string {
  const conditions = filters.own.map((sql) => sql.replaceAll("$T", alias));
  for (const item of items) {
    if (item.kind !== "embed" || !item.inner) continue;
    const inner = `e${++aliases}`;
    const { on } = relation(table, item.table, alias, inner);
    const extra = (filters.embedded.get(item.alias) ?? []).map((sql) => sql.replaceAll("$T", inner));
    conditions.push(`exists (select 1 from public.${ident(item.table)} ${inner} where ${[on, ...extra].join(" and ")})`);
  }
  return conditions.length ? ` where ${conditions.join(" and ")}` : "";
}

function orderFor(order: string | null, alias: string): string {
  if (!order) return "";
  return ` order by ${order.split(",").map((term) => {
    const [column, ...flags] = term.split(".");
    return `${alias}.${ident(column)}${flags.includes("desc") ? " desc" : ""}${
      flags.includes("nullslast") ? " nulls last" : flags.includes("nullsfirst") ? " nulls first" : ""}`;
  }).join(", ")}`;
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text ? JSON.parse(text) : undefined;
}

function send(res: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}) {
  res.writeHead(status, { "Content-Type": "application/json", ...headers });
  res.end(body === undefined ? undefined : JSON.stringify(body));
}

async function table(req: IncomingMessage, res: ServerResponse, name: string, params: URLSearchParams) {
  if (!tables.includes(name)) {
    return send(res, 404, { code: "PGRST205", message: `Could not find the table 'public.${name}'`, details: null, hint: null });
  }
  const from = `public.${ident(name)}`;
  const items = parseSelect(params.get("select") ?? "*");
  const filters = parseFilters(params);
  const prefer = String(req.headers.prefer ?? "");
  const single = String(req.headers.accept ?? "").includes("vnd.pgrst.object");
  const limit = params.has("limit") ? ` limit ${Number(params.get("limit"))}` : "";
  const offset = params.has("offset") ? ` offset ${Number(params.get("offset"))}` : "";

  let sql: string;
  let args: string[] = [];
  let counted: number | undefined;
  if (req.method === "GET" || req.method === "HEAD") {
    const where = whereFor(name, "t", items, filters);
    sql = `select ${objectFor(name, "t", items, filters)} as row from ${from} t${where}${orderFor(params.get("order"), "t")}${limit}${offset}`;
    if (prefer.includes("count=")) {
      counted = (await db.query<{ n: number }>(`select count(*)::int as n from ${from} t${where}`)).rows[0].n;
    }
  } else {
    let change: string;
    if (req.method === "POST") {
      const body = await readBody(req);
      const rows = (Array.isArray(body) ? body : [body]) as Record<string, unknown>[];
      const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))].map(ident);
      args = [JSON.stringify(rows)];
      change = columns.length
        ? `insert into ${from} (${columns.join(", ")}) select ${columns.join(", ")} from jsonb_populate_recordset(null::${from}, $1::jsonb)`
        : `insert into ${from} default values`;
      if (!columns.length) args = [];
      const merge = prefer.includes("resolution=merge-duplicates");
      if (merge || prefer.includes("resolution=ignore-duplicates")) {
        const conflict = params.get("on_conflict")?.split(",") ?? await primaryKey(name);
        change += ` on conflict (${conflict.map(ident).join(", ")}) do ${
          merge ? `update set ${columns.map((column) => `${column} = excluded.${column}`).join(", ")}` : "nothing"}`;
      }
    } else if (req.method === "PATCH") {
      const patch = await readBody(req) as Record<string, unknown>;
      const columns = Object.keys(patch).map(ident);
      args = [JSON.stringify(patch)];
      change = `update ${from} t set ${columns.map((column) =>
        `${column} = (select ${column} from jsonb_populate_record(null::${from}, $1::jsonb))`).join(", ")}${whereFor(name, "t", items, filters)}`;
    } else if (req.method === "DELETE") {
      change = `delete from ${from} t${whereFor(name, "t", items, filters)}`;
    } else throw new Unsupported(`${req.method}`);
    sql = `with r as (${change} returning *) select ${objectFor(name, "r", items, { own: [], embedded: new Map() })} as row from r`;
  }

  const rows = (await db.query<{ row: unknown }>(sql, args)).rows.map((result) => result.row);
  const total = counted ?? (prefer.includes("count=") ? rows.length : undefined);
  const headers: Record<string, string> = total === undefined ? {}
    : { "Content-Range": `${rows.length ? `0-${rows.length - 1}` : "*"}/${total}` };
  if (req.method === "HEAD") return send(res, 200, undefined, headers);
  if (req.method !== "GET" && !prefer.includes("return=representation")) {
    return send(res, req.method === "POST" ? 201 : 204, undefined, headers);
  }
  if (single) {
    if (rows.length !== 1) {
      return send(res, 406, { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned", details: `The result contains ${rows.length} rows`, hint: null });
    }
    return send(res, 200, rows[0], headers);
  }
  return send(res, req.method === "POST" ? 201 : 200, rows, headers);
}

async function primaryKey(name: string): Promise<string[]> {
  const { rows } = await db.query<{ column: string }>(
    `select a.attname as column from pg_index i
       join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
      where i.indrelid = $1::regclass and i.indisprimary`, [`public.${name}`]);
  return rows.map((row) => row.column);
}

async function rpc(req: IncomingMessage, res: ServerResponse, name: string) {
  const { rows: [fn] } = await db.query<{ many: boolean; composite: boolean; result: string }>(
    `select p.proretset as many, t.typtype = 'c' as composite, t.typname as result
       from pg_proc p join pg_type t on t.oid = p.prorettype
      where p.pronamespace = 'public'::regnamespace and p.proname = $1`, [name]);
  if (!fn) return send(res, 404, { code: "PGRST202", message: `Could not find the function public.${name}`, details: null, hint: null });
  const args = Object.entries((await readBody(req) ?? {}) as Record<string, unknown>).map(([key, value]) =>
    `${ident(key)} => ${
      value === null ? "null"
        : Array.isArray(value) && !value.some((item) => typeof item === "object")
          ? `array[${value.map((item) => literal(String(item))).join(", ")}]`
          : literal(typeof value === "object" ? JSON.stringify(value) : String(value))}`);
  const call = `public.${ident(name)}(${args.join(", ")})`;
  if (fn.result === "void") {
    await db.query(`select ${call}`);
    return send(res, 204);
  }
  if (fn.many || fn.composite) {
    const { rows } = await db.query<{ row: unknown }>(`select to_jsonb(f) as row from ${call} f`);
    return send(res, 200, fn.many ? rows.map((result) => result.row) : rows[0]?.row ?? null);
  }
  const { rows } = await db.query<{ value: unknown }>(`select to_jsonb(${call}) as value`);
  return send(res, 200, rows[0].value);
}

// ── Realtime ────────────────────────────────────────────────────────────────

type Subscription = { socket: WebSocket; topic: string; joinRef: string | null; changes: { id: number; table: string }[]; arrays: boolean };
const subscriptions = new Set<Subscription>();

// Protocol 2.0.0 frames are arrays; 1.0.0 frames are objects.
function frame(arrays: boolean, topic: string, event: string, payload: unknown, ref: string | null, joinRef: string | null) {
  return JSON.stringify(arrays ? [joinRef, ref, topic, event, payload] : { topic, event, payload, ref, join_ref: joinRef });
}

function connected(socket: WebSocket, url: URL) {
  const arrays = url.searchParams.get("vsn") === "2.0.0";
  socket.on("message", (data) => {
    const message = JSON.parse(String(data));
    const [joinRef, ref, topic, event, payload] = Array.isArray(message)
      ? message
      : [message.join_ref ?? null, message.ref, message.topic, message.event, message.payload];
    let response = {};
    if (event === "phx_join") {
      const wanted = (payload?.config?.postgres_changes ?? []) as { table: string }[];
      const changes = wanted.map((change, index) => ({ ...change, id: index + 1 }));
      subscriptions.add({ socket, topic, joinRef, changes, arrays });
      response = { postgres_changes: changes };
    }
    if (event === "phx_leave") {
      for (const sub of subscriptions) if (sub.socket === socket && sub.topic === topic) subscriptions.delete(sub);
    }
    if (event !== "access_token") socket.send(frame(arrays, topic, "phx_reply", { status: "ok", response }, ref, joinRef));
  });
  socket.on("close", () => {
    for (const sub of subscriptions) if (sub.socket === socket) subscriptions.delete(sub);
  });
}

async function broadcast(name: string, type: "INSERT" | "UPDATE", record: Record<string, unknown>) {
  const { rows: columns } = await db.query(
    `select attname as name, format_type(atttypid, null) as type from pg_attribute
      where attrelid = $1::regclass and attnum > 0 and not attisdropped`, [`public.${name}`]);
  for (const sub of subscriptions) {
    const ids = sub.changes.filter((change) => change.table === name).map((change) => change.id);
    if (!ids.length) continue;
    sub.socket.send(frame(sub.arrays, sub.topic, "postgres_changes", {
      ids,
      data: { type, schema: "public", table: name, commit_timestamp: new Date().toISOString(), columns, record, old_record: {}, errors: null },
    }, null, null));
  }
}

// ── test controls ───────────────────────────────────────────────────────────

async function control(req: IncomingMessage, res: ServerResponse, action: string) {
  const body = await readBody(req) as { sql?: string; params?: unknown[]; table?: string; record?: Record<string, unknown> } | undefined;
  if (action === "reset") {
    await db.exec(`truncate ${tables.map((name) => `public.${ident(name)}`).join(", ")} restart identity cascade`);
    return send(res, 200, {});
  }
  if (action === "sql") return send(res, 200, (await db.query(body!.sql!, body!.params)).rows);
  // Insert a row and announce it, the way the feeder and Realtime do together.
  if (action === "live") {
    const { rows } = await db.query<{ row: Record<string, unknown> }>(
      `with r as (insert into public.${ident(body!.table!)} (${Object.keys(body!.record!).map(ident).join(", ")})
         select ${Object.keys(body!.record!).map(ident).join(", ")} from jsonb_populate_record(null::public.${ident(body!.table!)}, $1::jsonb)
         returning *) select to_jsonb(r) as row from r`, [JSON.stringify(body!.record)]);
    await broadcast(body!.table!, "INSERT", rows[0].row);
    return send(res, 200, rows[0].row);
  }
  return send(res, 404);
}

/** Start it on `port` (0 for any free one). test/fake-supabase.sql.test.ts checks it. */
export async function startFakeSupabase(port: number): Promise<{ url: string; close: () => Promise<void> }> {
  db = await makeTestDb();
  foreignKeys = (await db.query<ForeignKey>(
    `select c.conrelid::regclass::text as child, a.attname as column, c.confrelid::regclass::text as parent, b.attname as target
       from pg_constraint c
       join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
       join pg_attribute b on b.attrelid = c.confrelid and b.attnum = c.confkey[1]
      where c.contype = 'f' and c.connamespace = 'public'::regnamespace`)).rows;
  tables = (await db.query<{ name: string }>("select tablename as name from pg_tables where schemaname = 'public'")).rows.map((row) => row.name);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const match = url.pathname.match(/^\/(rest\/v1\/rpc|rest\/v1|__test)\/([a-z_0-9]+)$/);
      if (url.pathname === "/ready") return send(res, 200, {});
      if (match?.[1] === "rest/v1/rpc") return await rpc(req, res, match[2]);
      if (match?.[1] === "rest/v1") return await table(req, res, match[2], url.searchParams);
      if (match?.[1] === "__test") return await control(req, res, match[2]);
      return send(res, 404, { statusCode: "404", error: "not_found", message: "Not found" });
    } catch (error) {
      const { code, message } = error as Error & { code?: string };
      // Loud, because the app swallows query errors into a generic 503.
      console.error(`[fake-supabase] ${req.method} ${url.pathname}${url.search}: ${message}`);
      return send(res, error instanceof Unsupported ? 501 : 400, { code: code ?? "FAKE", message, details: null, hint: null });
    }
  });
  const sockets = new WebSocketServer({ server, path: "/realtime/v1/websocket" });
  sockets.on("connection", (socket, req) => connected(socket, new URL(req.url ?? "/", "http://localhost")));
  await new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: async () => {
      for (const socket of sockets.clients) socket.terminate();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await db.close();
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  void startFakeSupabase(Number(process.env.FAKE_SUPABASE_PORT ?? 54399))
    .then(({ url }) => console.log(`[fake-supabase] listening on ${url}`));
}
