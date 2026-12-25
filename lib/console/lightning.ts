// Recent flashes near the station. One request covers only the last five minutes,
// so what earlier ones found is kept here and a screen just opened gets half an hour.

export type Flash = { id: string; lat: number; lon: number; observedAt: string };
export const FLASH_HISTORY_MS = 30 * 60_000;

type XweatherFlash = { id?: unknown; loc?: { lat?: unknown; long?: unknown }; ob?: { dateTimeISO?: unknown } };

export function parseFlashes(payload: unknown, now: number): Flash[] {
  const { success, response, error } = (payload ?? {}) as { success?: boolean; response?: unknown; error?: { code?: string } | null };
  // No lightning is reported as a warning, not as an empty success.
  if (!Array.isArray(response) || (success !== true && error?.code !== "warn_no_data")) throw new Error("Invalid Xweather response");
  return (response as XweatherFlash[]).flatMap((item) => {
    const lat = item?.loc?.lat, lon = item?.loc?.long, time = Date.parse(String(item?.ob?.dateTimeISO ?? ""));
    if (typeof item?.id !== "string" || typeof lat !== "number" || typeof lon !== "number") return [];
    if (!Number.isFinite(time) || time < now - 6 * 60_000 || time > now + 60_000) return [];
    return [{ id: item.id, lat, lon, observedAt: new Date(time).toISOString() }];
  });
}

export function mergeFlashes(previous: Flash[], next: Flash[], now: number): Flash[] {
  const recent = [...previous, ...next].filter((flash) => Date.parse(flash.observedAt) >= now - FLASH_HISTORY_MS);
  return [...new Map(recent.map((flash) => [flash.id, flash])).values()];
}
