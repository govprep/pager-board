import type { FireWeatherCell, FireWeatherDay, FireWeatherForecast, FireWeatherRating, OutlookEntry } from "./types";
import { forecastDayAt, sydneyDay } from "./display";

const weekdays = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const ratingCodes: Record<string, FireWeatherRating> = { NoR: "No rating", MOD: "Moderate", HI: "High", EXT: "Extreme", CAT: "Catastrophic" };

function decodeHtml(value: string) {
  return value.replace(/&(?:nbsp|amp|lt|gt|quot|#39|#x27);/gi, entity => ({
    "&nbsp;": " ", "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'", "&#x27;": "'",
  })[entity.toLowerCase()] || entity);
}

function visibleText(html: string) {
  return decodeHtml(html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " "))
    .replace(/\s+/g, " ").trim();
}

function forecastRow(text: string, name: string) {
  const namePattern = new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "gi");
  for (const match of text.matchAll(namePattern)) {
    const following = text.slice(match.index! + match[0].length, match.index! + match[0].length + 250);
    const tokens = [...following.matchAll(/\b(NoR|MOD|HI|EXT|CAT)\s*(\d{1,3})\b/g)];
    if (tokens.length >= 7 && tokens[0].index < 35 && tokens[6].index < 150) {
      return tokens.slice(0, 7).map(token => ({ rating: ratingCodes[token[1]], fbi: Number(token[2]) }));
    }
  }
  throw new Error(`BoM row '${name}' was not found with seven FBI values`);
}
function optionalForecastRow(text: string, name: string) {
  try { return forecastRow(text, name); } catch { return null; }
}

function issueDate(text: string) {
  const match = text.match(/Issued at\s+(\d{1,2}):(\d{2})\s*(am|pm)\s+(EDT|EST)\s+on\s+(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\s+(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/i);
  if (!match) throw new Error("BoM issue date was not found");
  const [, hourText, minuteText, meridiem, zone, dayText, monthText, yearText] = match;
  const month = months.findIndex(item => item.toLowerCase() === monthText.toLowerCase());
  if (month < 0) throw new Error("BoM issue month was not recognised");
  const localHour = Number(hourText) % 12 + (meridiem.toLowerCase() === "pm" ? 12 : 0);
  const utcHour = localHour - (zone.toUpperCase() === "EDT" ? 11 : 10);
  const year = Number(yearText), day = Number(dayText);
  const issuedAt = new Date(Date.UTC(year, month, day, utcHour, Number(minuteText))).toISOString();
  return { issuedAt, year, month, day };
}

export function parseFireWeatherHtml(html: string): FireWeatherForecast {
  const text = visibleText(html);
  if (!text.includes("IDN10026") || !text.includes("Fire Danger Ratings Days")) throw new Error("Unexpected BoM fire danger product");
  const { issuedAt, year, month, day } = issueDate(text);
  const firstWeekday = text.match(/District\s+(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)\b/i)?.[1];
  if (!firstWeekday) throw new Error("BoM forecast day headings were not found");
  const issueWeekday = new Date(Date.UTC(year, month, day)).getUTCDay();
  const offset = (weekdays.findIndex(value => value.toLowerCase() === firstWeekday.toLowerCase()) - issueWeekday + 7) % 7;
  const wollondilly = forecastRow(text, "Wollondilly");
  const wingecarribee = optionalForecastRow(text, "Wingecarribee");
  const greaterSydney = forecastRow(text, "Greater Sydney Region");
  const illawarraShoalhaven = forecastRow(text, "Illawarra/Shoalhaven");
  const days: FireWeatherDay[] = Array.from({ length: 7 }, (_, index) => {
    const date = new Date(Date.UTC(year, month, day + offset + index));
    return { date: date.toISOString().slice(0, 10), wollondilly: wollondilly[index], wingecarribee: wingecarribee?.[index] ?? null, greaterSydney: greaterSydney[index], illawarraShoalhaven: illawarraShoalhaven[index] };
  });
  return { issuedAt, days };
}

// ── what the feeder keeps ───────────────────────────────────────────────────
// BoM's afternoon issue starts at tomorrow. The last rating published for today is
// kept beside it, or today's would vanish from the wall at the worst time of day.

export const OUTLOOK_OBJECT = "outlook.json";
export type StoredOutlook = { fetchedAt: string; forecast: FireWeatherForecast; entries: OutlookEntry[] };

const RETAIN_MS = 36 * 60 * 60_000;
const ratings = new Set<unknown>(Object.values(ratingCodes));
const isDate = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));

function validCell(value: unknown): value is FireWeatherCell {
  if (!value || typeof value !== "object") return false;
  const cell = value as Partial<FireWeatherCell>;
  return ratings.has(cell.rating) && typeof cell.fbi === "number" && Number.isFinite(cell.fbi);
}
function validDay(value: unknown): value is FireWeatherDay {
  if (!value || typeof value !== "object") return false;
  const day = value as Partial<FireWeatherDay>;
  return typeof day.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day.date)
    && validCell(day.wollondilly) && (day.wingecarribee === null || validCell(day.wingecarribee))
    && validCell(day.greaterSydney) && validCell(day.illawarraShoalhaven);
}

export function parseStoredOutlook(value: unknown): StoredOutlook | null {
  if (!value || typeof value !== "object") return null;
  const { fetchedAt, forecast, entries } = value as Partial<StoredOutlook>;
  if (!isDate(fetchedAt) || !forecast || !isDate(forecast.issuedAt) || !Array.isArray(forecast.days) || !forecast.days.every(validDay)) return null;
  if (!Array.isArray(entries) || !entries.every((entry) => entry && validDay(entry.day) && isDate(entry.issuedAt))) return null;
  return { fetchedAt, forecast, entries };
}

/** The newest rating published for each date from today on. */
export function mergeOutlook(previous: OutlookEntry[], forecast: FireWeatherForecast, now: number): OutlookEntry[] {
  const today = sydneyDay(now);
  const byDate = new Map(previous.filter((entry) => entry.day.date >= today).map((entry) => [entry.day.date, entry]));
  for (const day of forecast.days) {
    const held = byDate.get(day.date);
    if (day.date >= today && (!held || Date.parse(forecast.issuedAt) >= Date.parse(held.issuedAt))) {
      byDate.set(day.date, { day, issuedAt: forecast.issuedAt });
    }
  }
  return [...byDate.values()].sort((a, b) => a.day.date.localeCompare(b.day.date));
}

export function retainedDay(entries: OutlookEntry[], now: number, offset = 0): FireWeatherDay | undefined {
  const entry = forecastDayAt(entries.map((item) => ({ ...item, date: item.day.date })), now, offset);
  if (!entry) return undefined;
  const age = now - Date.parse(entry.issuedAt);
  return age >= -5 * 60_000 && age <= RETAIN_MS ? entry.day : undefined;
}
