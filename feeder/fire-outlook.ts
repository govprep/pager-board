import type { SupabaseClient } from "@supabase/supabase-js";
import { mergeOutlook, OUTLOOK_OBJECT, parseFireWeatherHtml, parseStoredOutlook, type StoredOutlook } from "../lib/console/outlook";
import { FIRE_WEATHER_BUCKET } from "../lib/fire-weather-snapshot";

// BoM's 7-day fire danger outlook, for the console. Published beside the station
// observations and for the same reason: BoM's login never leaves this host.

const URL = "https://reg.bom.gov.au/fwo/reg/IDN10026.html";
const REFRESH_MS = 15 * 60_000;
const MAX_ISSUE_AGE_MS = 48 * 60 * 60_000;

export async function publishFireOutlook(db: SupabaseClient, fetchImpl: typeof fetch = fetch, now = Date.now()): Promise<StoredOutlook> {
  const { BOM_USER: user, BOM_PASS: pass } = process.env;
  if (!user || !pass) throw new Error("BOM_USER/BOM_PASS not set");
  const res = await fetchImpl(URL, {
    headers: { Authorization: `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`, Accept: "text/html" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!res.ok) throw new Error(`BoM HTTP ${res.status}`);
  const forecast = parseFireWeatherHtml(await res.text());
  if (now - Date.parse(forecast.issuedAt) > MAX_ISSUE_AGE_MS) throw new Error(`BoM's latest issue is from ${forecast.issuedAt}`);

  const bucket = db.storage.from(FIRE_WEATHER_BUCKET);
  // Nothing stored yet is the first run. Anything else unreadable costs only the
  // rating kept from an earlier issue, which is no reason to withhold this one.
  const { data } = await bucket.download(OUTLOOK_OBJECT);
  let entries: StoredOutlook["entries"] = [];
  try {
    entries = data ? parseStoredOutlook(JSON.parse(await data.text()))?.entries ?? [] : [];
  } catch { /* replaced below */ }

  const outlook = { fetchedAt: new Date(now).toISOString(), forecast, entries: mergeOutlook(entries, forecast, now) };
  const { error } = await bucket.upload(OUTLOOK_OBJECT, Buffer.from(JSON.stringify(outlook)), {
    contentType: "application/json", cacheControl: "60", upsert: true,
  });
  if (error) throw error;
  return outlook;
}

/** The bucket is made by startFireWeatherSnapshots; until it exists this fails and tries again. */
export function startFireOutlook(db: SupabaseClient): void {
  const publish = () => publishFireOutlook(db)
    .then(({ forecast }) => console.log(`[fire-outlook] published the issue of ${forecast.issuedAt}`))
    .catch((error) => console.error("[fire-outlook]", error instanceof Error ? error.message : error));
  void publish();
  setInterval(() => void publish(), REFRESH_MS);
}
