import { sydneyDay } from "./display";
import type { ForecastPoint } from "./types";

type Reading = { value: number; time: string; direction: number | null };
type Field = "temperature" | "humidity" | "windKmh" | "gustKmh";

/** What the forecast still holds for today in Sydney, from the current hour to midnight. */
export function restOfDay(points: ForecastPoint[], now: number) {
  const today = sydneyDay(now);
  const hour = Math.floor(now / 3_600_000) * 3_600_000;
  const left = points.filter((point) => Date.parse(point.time) >= hour && sydneyDay(Date.parse(point.time)) === today);
  const extreme = (field: Field, sign: 1 | -1) => left.reduce<Reading | null>((best, point) => {
    const value = point[field];
    return value == null || (best && value * sign <= best.value * sign) ? best : { value, time: point.time, direction: point.windDirection };
  }, null);
  // Rain is the total for the hour ending at its time, so midnight's belongs to today.
  const rain = points.filter((point) => Date.parse(point.time) > now && sydneyDay(Date.parse(point.time) - 1) === today).map((point) => point.rain);
  return {
    high: extreme("temperature", 1),
    humidityLow: extreme("humidity", -1),
    wind: extreme("windKmh", 1),
    gust: extreme("gustKmh", 1),
    rain: rain.length && rain.every((value) => value != null) ? rain.reduce((sum, value) => sum + value!, 0) : null,
  };
}
