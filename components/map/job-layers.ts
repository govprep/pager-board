import type mapboxgl from "mapbox-gl";
import { CLUSTER_TINT, type JobFeature } from "@/lib/map-features";
import { LYR, SRC } from "./style";

// The job sources and everything drawn from them: heat, halos, pulse, clusters,
// the selected ring, and the dots themselves. Order is draw order.
export function installJobLayers(
  map: mapboxgl.Map,
  data: { type: "FeatureCollection"; features: JobFeature[] },
): void {
  if (!map.getSource(SRC.plain)) {
    map.addSource(SRC.plain, { type: "geojson", data });
  }
  if (!map.getSource(SRC.clustered)) {
    map.addSource(SRC.clustered, {
      type: "geojson",
      data,
      cluster: true,
      // Stops clustering once the streets are readable — past this zoom you're
      // looking at one town and want its jobs separately.
      clusterMaxZoom: 11,
      clusterRadius: 46,
      // Rolled up as the points are grouped, for CLUSTER_TINT above.
      clusterProperties: {
        fires: ["+", ["case", ["==", ["get", "cls"], "fire"], 1, 0]],
        rescues: ["+", ["case", ["==", ["get", "cls"], "rescue"], 1, 0]],
      },
    });
  }

  if (!map.getLayer(LYR.heat)) {
    map.addLayer({
      id: LYR.heat,
      type: "heatmap",
      source: SRC.plain,
      maxzoom: 13,
      paint: {
        "heatmap-weight": ["get", "weight"],
        "heatmap-intensity": ["interpolate", ["linear"], ["zoom"], 4, 1, 13, 3],
        // Cool where it's quiet, hot where the traffic stacks up. Starts fully
        // transparent so an empty part of the state stays the basemap.
        "heatmap-color": [
          "interpolate", ["linear"], ["heatmap-density"],
          0, "rgba(0,0,0,0)",
          0.2, "rgba(37,99,235,0.45)",
          0.4, "rgba(34,211,238,0.55)",
          0.6, "rgba(250,204,21,0.70)",
          0.8, "rgba(249,115,22,0.82)",
          1, "rgba(239,68,68,0.92)",
        ],
        "heatmap-radius": ["interpolate", ["linear"], ["zoom"], 4, 16, 9, 34, 13, 58],
        // Hands over to the markers as they become individually readable.
        "heatmap-opacity": ["interpolate", ["linear"], ["zoom"], 10.5, 0.9, 13, 0],
      },
    });
  }

  // The "somewhere in this suburb" halo, under everything else.
  if (!map.getLayer(LYR.approx)) {
    map.addLayer({
      id: LYR.approx,
      type: "circle",
      source: SRC.clustered,
      filter: ["all", ["!", ["has", "point_count"]], ["!=", ["get", "precision"], "exact"]],
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 8, 10, 12, 26, 15, 54],
        "circle-color": ["get", "color"],
        "circle-opacity": 0.13,
        "circle-stroke-width": 1,
        "circle-stroke-color": ["get", "color"],
        "circle-stroke-opacity": 0.35,
      },
    });
  }

  if (!map.getLayer(LYR.pulse)) {
    map.addLayer({
      id: LYR.pulse,
      type: "circle",
      source: SRC.plain,
      filter: ["==", ["get", "fresh"], true],
      paint: {
        "circle-radius": 10,
        "circle-color": "rgba(0,0,0,0)",
        "circle-stroke-width": 2,
        "circle-stroke-color": ["get", "color"],
        "circle-stroke-opacity": 0.8,
      },
    });
  }

  // Clusters read as one of the board's own badges rather than as a coloured
  // blob: a dark chip, a coloured edge, the count in that colour, and a soft
  // glow of it behind. The colour is what the group *contains* — a fire
  // anywhere in it makes it red — so zoomed out to the state you can see
  // where the fires are without opening a single one. A plain count can only
  // tell you where the traffic is, which the heat map already says better.
  if (!map.getLayer(LYR.clusterGlow)) {
    map.addLayer({
      id: LYR.clusterGlow,
      type: "circle",
      source: SRC.clustered,
      filter: ["has", "point_count"],
      paint: {
        "circle-radius": ["step", ["get", "point_count"], 26, 5, 32, 15, 40],
        "circle-color": CLUSTER_TINT,
        "circle-opacity": 0.14,
        "circle-blur": 0.45,
      },
    });
    map.addLayer({
      id: LYR.clusters,
      type: "circle",
      source: SRC.clustered,
      filter: ["has", "point_count"],
      paint: {
        "circle-radius": ["step", ["get", "point_count"], 15, 5, 19, 15, 24],
        "circle-color": "rgba(10,10,12,0.93)",
        "circle-stroke-width": 2,
        "circle-stroke-color": CLUSTER_TINT,
      },
    });
    map.addLayer({
      id: LYR.clusterCount,
      type: "symbol",
      source: SRC.clustered,
      filter: ["has", "point_count"],
      layout: {
        "text-field": ["get", "point_count_abbreviated"],
        "text-size": ["step", ["get", "point_count"], 12, 15, 13],
        "text-allow-overlap": true,
        "text-ignore-placement": true,
      },
      paint: { "text-color": CLUSTER_TINT },
    });
  }

  if (!map.getLayer(LYR.selected)) {
    map.addLayer({
      id: LYR.selected,
      type: "circle",
      source: SRC.plain,
      filter: ["==", ["get", "key"], ""],
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 12, 14, 20],
        "circle-color": "rgba(0,0,0,0)",
        "circle-stroke-width": 2,
        "circle-stroke-color": "#ffffff",
        "circle-stroke-opacity": 0.9,
      },
    });
  }

  if (!map.getLayer(LYR.point)) {
    map.addLayer({
      id: LYR.point,
      type: "circle",
      source: SRC.clustered,
      filter: ["!", ["has", "point_count"]],
      paint: {
        "circle-radius": ["interpolate", ["linear"], ["zoom"], 5, 5, 10, 8, 14, 11],
        "circle-color": ["get", "color"],
        // A dot that came off the page gets a hard white edge; one we placed
        // from text gets a soft one, so the difference is visible without
        // opening anything.
        "circle-stroke-width": 2,
        "circle-stroke-color": [
          "case", ["==", ["get", "precision"], "exact"], "#ffffff", "rgba(255,255,255,0.45)",
        ],
        "circle-opacity": ["case", ["==", ["get", "precision"], "exact"], 1, 0.8],
      },
    });
    map.addLayer({
      id: LYR.label,
      type: "symbol",
      source: SRC.clustered,
      filter: ["!", ["has", "point_count"]],
      // Only once the map is down to a town — at state zoom this is a wall of
      // overlapping words.
      minzoom: 10.5,
      layout: {
        "text-field": ["get", "label"],
        "text-size": 10.5,
        "text-offset": [0, 1.3],
        "text-anchor": "top",
        "text-max-width": 12,
        "text-optional": true,
      },
      paint: {
        "text-color": "#e5e7eb",
        "text-halo-color": "rgba(0,0,0,0.85)",
        "text-halo-width": 1.4,
      },
    });
  }
}
