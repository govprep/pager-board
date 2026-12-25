import type { SupabaseClient } from "@supabase/supabase-js";
import { toIncident } from "../lib/incident-row";
import type { AlertPrefs } from "../lib/alert-prefs";
import { lgaKey } from "../lib/lga";
import { run } from "./push-queue";
import { isStale, matchable, matchingPage, maxAgeMin } from "./push-rules";

// `npm run alerts check <incident>`: what the delivery ledger says each device
// was told about a job, and for the rest, why nothing was sent.

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = any;

export function prefsOf(row: Row): AlertPrefs {
  return {
    alertAll: row.alert_all ?? true,
    lgas: row.lgas ?? [],
    stations: row.stations ?? [],
    fireDigest: !!row.fire_digest,
  };
}

// "…VwWNXxgiUM" — enough of the endpoint to tell devices apart, and the push
// service it belongs to (apple / google / mozilla).
export function shortEndpoint(endpoint: string): string {
  let host = "?";
  try {
    host = new URL(endpoint).host.replace(/^(web\.)?push\./, "").replace(/\..*$/, "");
  } catch {
    /* keep "?" */
  }
  return `${host.padEnd(8)} …${endpoint.slice(-10)}`;
}

export function describePrefs(row: Row): string {
  const p = prefsOf(row);
  if (p.alertAll) return row.prefs_set_at ? "everything (chosen)" : "everything (never chose)";
  const bits: string[] = [];
  if (p.lgas.length) bits.push(`${p.lgas.length} LGA(s): ${p.lgas.join(", ")}`);
  if (p.stations.length) bits.push(`${p.stations.length} station(s): ${p.stations.join(", ")}`);
  return bits.length ? bits.join(" · ") : "NOTHING — narrowed but no areas picked";
}

function describeDelivery(d: Row): string {
  const bits = [`${d.kind} ${String(d.status).toUpperCase()}`];
  if (d.sent_at) {
    const seconds = Math.round((Date.parse(d.sent_at) - Date.parse(d.created_at)) / 1000);
    // Seeded from the previous feeder: sent before the ledger row existed.
    bits.push(seconds < 0 ? `at ${d.sent_at} (before the ledger)` : `at ${d.sent_at} (${seconds}s after queueing)`);
  } else {
    bits.push(`queued ${d.created_at}`);
  }
  if (d.attempts > 1 || (d.attempts && d.status !== "sent")) bits.push(`${d.attempts} attempt(s)`);
  if (d.status === "pending") bits.push(`next try ${d.next_attempt_at}`);
  if (d.status === "suppressed") bits.push("quiet hours");
  if (d.last_error) bits.push(d.last_error);
  return bits.join(" · ");
}

/** One incident, by number or row id, as printable lines. */
export async function explainJob(db: SupabaseClient, ref: string): Promise<string[]> {
  const pages = () => db.from("incidents").select("*");
  let rows: Row[] = await run("incident", pages().eq("incident_no", ref).order("received_at"));
  if (!rows?.length) {
    rows = await run("incident", pages().eq("id", ref));
    const no = rows?.[0]?.incident_no;
    if (no) rows = await run("incident", pages().eq("incident_no", no).order("received_at"));
  }
  if (!rows?.length) return [`No incident matching "${ref}".`];

  const incs = rows.map(toIncident);
  const key = incs[0].incidentNo?.trim() || incs[0].id;
  const job = incs.map(matchable);
  const lgas = [...new Set(job.map((p) => p.keys.lgaKey).filter(Boolean))];
  const stations = [...new Set(job.flatMap((p) => p.keys.stationKeys))];
  const out = [
    `${key} — ${incs.length} page(s), newest ${incs[incs.length - 1].receivedAt}`,
    ...incs.map((i) => `    ${i.unit || "?"} · ${i.location || "(no address)"}`),
    `  matches on: LGA ${lgas.join(", ") || "—"} · stations ${stations.join(", ") || "—"}`,
  ];
  if (!lgas.length && !stations.length) {
    out.push("  ⚠ nothing to match on: only devices set to everything can get this.");
  }
  out.push("");

  const [subs, ledger, follows] = await Promise.all([
    run<Row[]>("subscriptions", db.from("push_subscriptions")
      .select("*, member_devices(revoked_at, members(label, revoked_at))").order("created_at")),
    run<Row[]>("ledger", db.from("push_deliveries").select("*").eq("group_key", key).order("id")),
    run<Row[]>("follows", db.from("incident_subscriptions").select("endpoint").eq("incident_no", key)),
  ]);
  const following = new Set(follows.map((f) => f.endpoint));
  const shown = new Set<number>();

  for (const s of subs) {
    const mine = ledger.filter((d) => d.device_id === s.device_id);
    mine.forEach((d) => shown.add(d.id));
    const who = s.member_devices?.members?.label || "unnamed";
    out.push(`  ${shortEndpoint(s.endpoint)}  ${who}  —  ${describePrefs(s)}${following.has(s.endpoint) ? "  ·  following" : ""}`);
    for (const d of mine) out.push(`      ${describeDelivery(d)}`);
    if (!mine.some((d) => d.kind === "new")) out.push(`      no new-incident alert: ${whyNot(s)}`);
  }

  const orphans = ledger.filter((d) => !shown.has(d.id));
  if (orphans.length) {
    out.push("", "  devices that no longer have alerts switched on:");
    for (const d of orphans) out.push(`    ${String(d.device_id).slice(0, 8)}  ${describeDelivery(d)}`);
  }
  return out;

  function whyNot(s: Row): string {
    if (!s.device_id || !s.member_devices) return "subscription isn't linked to an enrolled device";
    if (s.member_devices.revoked_at) return "device access revoked";
    if (s.member_devices.members?.revoked_at) return "member access revoked";
    const prefs = prefsOf(s);
    if (matchingPage(prefs, job)) {
      const newest = Date.parse(incs[incs.length - 1].receivedAt);
      // Follow the evidence, not a guess: these are the ways a match goes unsent.
      if (Date.parse(s.created_at) > newest) return "matches, but alerts were switched on after its last page";
      if (s.prefs_set_at && Date.parse(s.prefs_set_at) > newest) return "matches now, but its areas were changed after the last page";
      return incs.every((i) => isStale(i))
        ? `matches, but there is no ledger row. Either it arrived over ${maxAgeMin()} min old, it predates the ledger, or it was missed`
        : "matches, not queued yet — if this persists, check the feeder is running";
    }
    if (!prefs.lgas.length && !prefs.stations.length) return "narrowed, but no areas picked";
    const wants = [...prefs.lgas.map((l) => lgaKey(l)), ...prefs.stations.map((n) => `station ${n}`)];
    const has = [...lgas, ...stations.map((n) => `station ${n}`)];
    return has.length
      ? `job is in ${has.join(", ")}; device watches ${wants.slice(0, 6).join(", ")}${wants.length > 6 ? ` +${wants.length - 6} more` : ""}`
      : "no page of this job carries an LGA or station to match on";
  }
}
