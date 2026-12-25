/**
 * majorIncidents.json's pubDate, e.g. "24/12/2026 8:57:00 PM". It is UTC (the
 * description of the same incident gives the Sydney time) and day first, which
 * Date.parse would read as a month.
 */
export function rfsTime(value: string): string | null {
  const match = value.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4}) (\d{1,2}):(\d{2}):(\d{2}) ([AP])M$/i);
  if (!match) return null;
  const [day, month, year, hour, minute, second] = match.slice(1, 7).map(Number);
  if (month < 1 || month > 12) return null;
  return new Date(Date.UTC(year, month - 1, day, hour % 12 + (match[7].toUpperCase() === "P" ? 12 : 0), minute, second)).toISOString();
}
