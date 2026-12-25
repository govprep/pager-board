import type { DashboardData, Feed, Incident } from "./types";

export type AlertKind = "advice" | "watch" | "emergency" | "other";
export const alertNames: Record<AlertKind, string> = { emergency: "Emergency Warning", watch: "Watch and Act", advice: "Advice", other: "Other" };
export function alertKind(level: string | null): AlertKind {
  const value = (level || "").toLowerCase().replace(/[^a-z]/g, "");
  if (value.includes("emergency")) return "emergency";
  if (value === "watch" || (value.includes("watch") && value.includes("act"))) return "watch";
  return value === "advice" ? "advice" : "other";
}
export function alertLabel(level: string | null) {
  return level?.toLowerCase().includes("planned") ? "Planned burn" : alertNames[alertKind(level)];
}
export function sortIncidents(items: Incident[]) {
  const rank = { emergency: 0, watch: 1, advice: 2, other: 3 };
  return [...items].sort((a, b) => rank[alertKind(a.level)] - rank[alertKind(b.level)] || (Date.parse(b.updatedAt || "") || 0) - (Date.parse(a.updatedAt || "") || 0) || a.id.localeCompare(b.id));
}
export const sydneyDay = (value: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Sydney", year: "numeric", month: "2-digit", day: "2-digit" }).format(value);
export function forecastDayAt<T extends { date: string }>(days: T[], now: number | null, offset = 0): T | undefined {
  if (now === null) return undefined;
  const [year, month, day] = sydneyDay(now).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + offset)).toISOString().slice(0, 10);
  return days.find(item => item.date === date);
}
export function isOld(stamp: string | null, now: number, minutes: number) {
  const time = Date.parse(stamp || "");
  return !Number.isFinite(time) || now - time > minutes * 60_000 || time - now > 5 * 60_000;
}
export function feedState<T>(feed: Feed<T>, now: number, minutes: number, disconnected = false): Feed<T> {
  return feed.status === "live" && (disconnected || isOld(feed.updatedAt, now, minutes)) ? { ...feed, status: "stale" } : feed;
}
/** Age the displayed snapshot even when requests stop completing. Never re-date yesterday's RFS declarations. */
export function ageDashboard(data: DashboardData, now: number, failed: boolean): DashboardData {
  const disconnected = failed || isOld(data.generatedAt, now, 3);
  const rfs = feedState(data.rfsFireDanger, now, 180, disconnected);
  const sameRatingDay = rfs.updatedAt && Number.isFinite(Date.parse(rfs.updatedAt)) && sydneyDay(Date.parse(rfs.updatedAt)) === sydneyDay(now);
  const observed = feedState(data.fireObservations, now, 45, disconnected);
  return { ...data,
    observation: feedState(data.observation, now, 45, disconnected),
    weatherForecast: feedState(data.weatherForecast, now, 180, disconnected),
    fireDanger: feedState(data.fireDanger, now, 30 * 60, disconnected),
    fireObservations: observed.status === "live" && observed.data.some(row => isOld(row.observedAt, now, 45)) ? { ...observed, status: "stale" } : observed,
    rfsIncidents: feedState(data.rfsIncidents, now, 3, disconnected),
    rfsFireDanger: sameRatingDay ? rfs : { ...rfs, status: "unavailable", data: [] },
  };
}
export function incidentDetail(item: Incident) {
  const normalize = (text: string) => text.toLowerCase().replace(/[^a-z0-9]/g, "");
  const title = normalize(item.title), location = normalize(item.location);
  const parts = [];
  if (item.category && item.category.toLowerCase() !== alertLabel(item.level).toLowerCase()) parts.push(item.category);
  if (location && !location.startsWith(title) && !title.startsWith(location)) parts.push(item.location);
  if (item.sizeHa != null) parts.push(`${item.sizeHa.toLocaleString("en-AU")} ha`);
  return parts.join(" · ");
}
export type Screen = "area" | "district" | "weather" | "fire";
export type Playback = { screen: Screen; page: number; elapsed: number; auto: boolean };
/** Keep two incident rows in view and traverse the rest in one district visit. */
export function incidentScrollDuration(count: number, seconds: number) {
  return count > 2 ? Math.max(seconds, 6 * (count - 2) + 6) : seconds;
}
export function incidentScrollPosition(count: number, elapsed: number, duration: number) {
  if (count <= 2) return 0;
  const travel = Math.max(1, duration - 6);
  return (count - 2) * Math.max(0, Math.min(1, (elapsed - 3) / travel));
}
export function advancePlayback(state: Playback, pages: number, seconds: number): Playback {
  if (!state.auto) return state;
  if (state.elapsed + 1 < seconds) return { ...state, elapsed: state.elapsed + 1 };
  if (state.page + 1 < pages) return { ...state, page: state.page + 1, elapsed: 0 };
  const order: Screen[] = ["area", "district", "weather", "fire"];
  return { ...state, screen: order[(order.indexOf(state.screen) + 1) % order.length], page: 0, elapsed: 0 };
}
