// Names and starting values shared by everything that talks to Mapbox.

// Where the map opens before there is anything to fit to: the NSW/ACT corner the
// feed actually covers, not the middle of the continent.
export const HOME: { center: [number, number]; zoom: number } = {
  center: [150.6, -33.6],
  zoom: 5.4,
};

export const STYLES = {
  dark: "mapbox://styles/mapbox/dark-v11",
  satellite: "mapbox://styles/mapbox/satellite-streets-v12",
} as const;
export type BaseMap = keyof typeof STYLES;

// Two sources over the same features. Clustering is what keeps a busy hour
// legible at state zoom, but a clustered source has nothing left to make a heat
// map out of — the points have already been collapsed — so the heat layer and
// the new-job pulse read the plain one.
export const SRC = {
  plain: "jobs",
  clustered: "jobs-clustered",
  weather: "fire-weather-stations",
  weatherCoverage: "fire-weather-coverage",
};

export const LYR = {
  weatherOuter: "fire-weather-outer",
  weatherMiddle: "fire-weather-middle",
  weatherCore: "fire-weather-core",
  weatherStation: "fire-weather-station",
  weatherSelected: "fire-weather-selected",
  heat: "jobs-heat",
  approx: "jobs-approx",
  pulse: "jobs-pulse",
  clusterGlow: "jobs-cluster-glow",
  clusters: "jobs-clusters",
  clusterCount: "jobs-cluster-count",
  point: "jobs-point",
  selected: "jobs-selected",
  label: "jobs-label",
};
export const WEATHER_SURFACE_LAYERS = [LYR.weatherOuter, LYR.weatherMiddle, LYR.weatherCore] as const;
