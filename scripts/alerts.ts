/**
 * Inspect and tidy the phones enrolled for push alerts.
 *
 *   npm run alerts                    — list every subscription and its areas
 *   npm run alerts check <no|id>      — who was told about an incident, and why not?
 *   npm run alerts forget <tail>      — drop a subscription (match its last chars)
 *
 * The list is the answer to "why did my phone buzz for that?": a device on
 * `everything (never chose)` was enrolled before the area picker existed and has
 * simply never been asked. It keeps getting the lot until someone opens the
 * picker on it — the board now offers that automatically on the next visit — or
 * until you `forget` it here.
 *
 * Reads NEXT_PUBLIC_SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY from .env.local.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createServerClient } from "../lib/supabase-server";
import { describePrefs, explainJob, shortEndpoint } from "../feeder/push-report";

function loadEnvLocal() {
  const envPath = join(import.meta.dirname ?? __dirname, "..", ".env.local");
  try {
    const raw = readFileSync(envPath, "utf-8");
    for (const line of raw.split(/\r?\n/)) {
      const t = line.trim();
      if (!t || t.startsWith("#")) continue;
      const eq = t.indexOf("=");
      if (eq === -1) continue;
      const key = t.slice(0, eq).trim();
      const val = t.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
      if (!(key in process.env)) process.env[key] = val;
    }
  } catch {
    /* no .env.local — rely on the ambient environment */
  }
}
loadEnvLocal();

const url = process.env.NEXT_PUBLIC_SUPABASE_URL ?? "";
const key = process.env.SUPABASE_SERVICE_ROLE_KEY ?? "";
if (!url || !key) {
  console.error("Set NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in .env.local");
  process.exit(1);
}
const db = createServerClient(url, key);

async function list() {
  const { data, error } = await db
    .from("push_subscriptions")
    .select("*")
    .order("created_at", { ascending: true });
  if (error) throw new Error(error.message);
  if (!data?.length) return console.log("No devices enrolled for push.");

  const { data: follows, error: followsError } = await db.from("incident_subscriptions").select("endpoint");
  if (followsError) throw new Error(followsError.message);
  const followCount = new Map<string, number>();
  for (const f of follows ?? []) followCount.set(f.endpoint, (followCount.get(f.endpoint) ?? 0) + 1);

  console.log(`${data.length} device(s) enrolled:\n`);
  for (const row of data) {
    const enrolled = String(row.created_at).slice(0, 10);
    const follows = followCount.get(row.endpoint) ?? 0;
    console.log(`  ${shortEndpoint(row.endpoint)}  enrolled ${enrolled}`);
    console.log(`    gets: ${describePrefs(row)}`);
    const { last_success_at: ok, last_failure_at: bad, last_error: why } = row;
    if (ok || bad) console.log(`    last delivered: ${ok ?? "never"}` + (why ? `  ·  last failure ${bad}: ${why}` : ""));
    console.log(
      `    device id: ${row.device_key ? row.device_key.slice(0, 8) : "— (pre-dates device ids)"}` +
        (follows ? `  ·  following ${follows} incident(s)` : ""),
    );
  }

  const unchosen = data.filter((r) => !r.prefs_set_at).length;
  if (unchosen) {
    console.log(
      `\n${unchosen} device(s) have never picked their areas, so they still get every` +
        `\nincident. The board offers them the picker next time they open it; use` +
        `\n\`npm run alerts forget <tail>\` to cut one loose in the meantime.`,
    );
  }
}

// What the delivery ledger recorded for one incident, device by device, and for
// each device it doesn't mention, why (see feeder/push-report.ts).
async function check(ref: string) {
  for (const line of await explainJob(db, ref)) console.log(line);
}

async function forget(tail: string) {
  const { data, error } = await db.from("push_subscriptions").select("endpoint, created_at");
  if (error) throw new Error(error.message);
  const matches = (data ?? []).filter((r) => r.endpoint.endsWith(tail));
  if (!matches.length) return console.log(`No subscription ends with "${tail}".`);
  if (matches.length > 1) {
    console.log(`"${tail}" matches ${matches.length} subscriptions — use more characters.`);
    return;
  }
  const { endpoint } = matches[0];
  const { error: delErr } = await db.from("push_subscriptions").delete().eq("endpoint", endpoint);
  if (delErr) throw new Error(delErr.message);
  console.log(`Dropped ${shortEndpoint(endpoint)} — that device gets nothing until it re-enables alerts.`);
}

async function main() {
  const [cmd, arg] = process.argv.slice(2);
  if (!cmd || cmd === "list") return list();
  if (cmd === "check" && arg) return check(arg);
  if (cmd === "forget" && arg) return forget(arg);
  console.log("Usage: npm run alerts [list | check <incident-no> | forget <endpoint-tail>]");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
