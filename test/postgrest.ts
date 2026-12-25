import type { PGlite } from "@electric-sql/pglite";

// Just enough PostgREST in front of the test Postgres for lib/store.ts to run
// against: supabase-js builds the same URL it builds in production, and this
// turns that URL back into SQL. So the filters are exercised as filters, quoting
// and wildcards included, rather than asserted as strings.

/** The hosted API's own ceiling: it truncates here without saying so. */
export const MAX_ROWS = 1000;

const quote = (value: string) => `'${value.replace(/'/g, "''")}'`;
const OPS: Record<string, string> = { eq: "=", neq: "<>", lt: "<", lte: "<=", gt: ">", gte: ">=", ilike: "ilike" };

/** A filter value: "quoted, with \" escapes" or bare up to the next delimiter. */
function readValue(text: string, at: number): [string, number] {
  if (text[at] !== '"') {
    let end = at;
    while (end < text.length && !",)".includes(text[end])) end++;
    return [text.slice(at, end), end];
  }
  let value = "";
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === "\\") value += text[++i];
    else if (text[i] === '"') return [value, i + 1];
    else value += text[i];
  }
  throw new Error(`Unterminated quote in ${text}`);
}

/** "(a.eq.1,and(b.lt.2,c.ilike.\"%x%\"))" → SQL. */
function readGroup(text: string, at: number, joiner: "or" | "and"): [string, number] {
  if (text[at] !== "(") throw new Error(`Expected a group in ${text}`);
  const parts: string[] = [];
  let i = at + 1;
  for (;;) {
    const nested = /^(or|and)(?=\()/.exec(text.slice(i));
    if (nested) {
      const [sql, end] = readGroup(text, i + nested[1].length, nested[1] as "or" | "and");
      parts.push(sql);
      i = end;
    } else {
      const head = /^([a-z_]+)\.([a-z]+)\./.exec(text.slice(i));
      if (!head || !OPS[head[2]]) throw new Error(`Unsupported filter at ${text.slice(i)}`);
      const [value, end] = readValue(text, i + head[0].length);
      parts.push(`${head[1]} ${OPS[head[2]]} ${quote(value)}`);
      i = end;
    }
    if (text[i] === ")") return [`(${parts.join(` ${joiner} `)})`, i + 1];
    if (text[i] !== ",") throw new Error(`Malformed filter at ${text.slice(i)}`);
    i++;
  }
}

function toSql(url: URL): string {
  const table = url.pathname.split("/").pop();
  const where: string[] = [];
  let order = "";
  let limit = MAX_ROWS;
  let offset = 0;
  for (const [name, value] of url.searchParams) {
    if (name === "select") continue;
    else if (name === "limit") limit = Math.min(MAX_ROWS, Number(value));
    else if (name === "offset") offset = Number(value);
    else if (name === "order") order = `order by ${value.split(",").map((o) => o.replace(".", " ")).join(", ")}`;
    else if (name === "or") where.push(readGroup(value, 0, "or")[0]);
    else if (value.startsWith("in.(")) {
      const values: string[] = [];
      for (let i = 4; value[i - 1] !== ")" && i < value.length;) {
        const [one, end] = readValue(value, i);
        values.push(quote(one));
        i = end + 1;
      }
      where.push(`${name} in (${values.join(", ")})`);
    } else {
      const [, op, operand] = /^([a-z]+)\.([\s\S]*)$/.exec(value)!;
      if (!OPS[op]) throw new Error(`Unsupported operator ${op}`);
      where.push(`${name} ${OPS[op]} ${quote(operand)}`);
    }
  }
  return `select ${url.searchParams.get("select") ?? "*"} from ${table} ` +
    `${where.length ? `where ${where.join(" and ")}` : ""} ${order} limit ${limit} offset ${offset}`;
}

/** A `fetch` that answers from `db`, and the list of requests it was asked for. */
export function postgrest(db: PGlite) {
  const requests: URL[] = [];
  const fetch = async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    // Session checks embed a joined table; any device is a good one here.
    if (url.pathname.endsWith("/member_devices")) {
      return Response.json({ id: url.searchParams.get("id")?.replace(/^eq\./, "") });
    }
    requests.push(url);
    const { rows } = await db.query<{ body: string }>(
      `select coalesce(json_agg(t), '[]')::text as body from (${toSql(url)}) t`,
    );
    return new Response(rows[0].body, { headers: { "Content-Type": "application/json" } });
  };
  return { fetch, requests };
}
