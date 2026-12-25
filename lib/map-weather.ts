import type { ExpressionSpecification } from "mapbox-gl";
import type { StationFuelObservation } from "./fire-weather-observations";

// The fire-weather view's palette and wording: AFDRS ratings, the surface's
// colour expression for each mode, and how a fuel is named on the card.

export type WeatherMode = "off" | "fdr" | "fbi";

export const AFDRS = [
  { name: "No Rating", min: 0, color: "#ffffff" },
  // Exact screen RGB values from AFAC's AFDRS Style Guidelines (2025).
  { name: "Moderate", min: 12, color: "#64bf30" },
  { name: "High", min: 24, color: "#fedd3a" },
  { name: "Extreme", min: 50, color: "#f78100" },
  { name: "Catastrophic", min: 100, color: "#ad0909" },
] as const;

export function ratingFor(code: number | null | undefined) {
  return code != null && code >= 0 && code < AFDRS.length ? AFDRS[code] : null;
}

export function ratingForFbi(fbi: number | null | undefined) {
  return ratingFor(fbi == null || fbi < 0 ? null :
    fbi >= 100 ? 4 : fbi >= 50 ? 3 : fbi >= 24 ? 2 : fbi >= 12 ? 1 : 0);
}

export function weatherColor(mode: WeatherMode): ExpressionSpecification {
  if (mode === "fbi") {
    // A continuous rendering for the numerical view, anchored to the official
    // FBI category thresholds. Exact values remain visible at station points.
    return [
      "interpolate", ["linear"], ["get", "maxFbi"],
      0, AFDRS[0].color,
      12, AFDRS[1].color,
      24, AFDRS[2].color,
      50, AFDRS[3].color,
      100, AFDRS[4].color,
    ];
  }
  return [
    "match", ["get", "maxFdr"],
    0, AFDRS[0].color,
    1, AFDRS[1].color,
    2, AFDRS[2].color,
    3, AFDRS[3].color,
    4, AFDRS[4].color,
    "#64748b",
  ];
}

export function fuelName(fuel: StationFuelObservation): string {
  const parts = [fuel.model, fuel.name].filter((part, index, all) =>
    part && (index === 0 || part.toLowerCase() !== all[0]?.toLowerCase()),
  );
  const named = parts.join(" — ") || "Fuel metadata unavailable";
  return fuel.code == null ? named : `${named} · type ${fuel.code}`;
}

/** The order the one weather button steps through: ratings, numbers, off. */
export function nextWeatherMode(mode: WeatherMode): WeatherMode {
  return mode === "fdr" ? "fbi" : mode === "fbi" ? "off" : "fdr";
}
