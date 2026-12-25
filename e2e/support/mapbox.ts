import type { Route } from "@playwright/test";

// The least of Mapbox that lets a real map load: a style with a raster source,
// a tile, and one geocoding answer. Requests still pass through the page's CSP
// before they get here, so a host the policy forgot fails the same as live.

const PIXEL = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPj/HwADBwIAMCbHYQAAAABJRU5ErkJggg==",
  "base64",
);

const STYLE = {
  version: 8,
  name: "e2e",
  glyphs: "mapbox://fonts/mapbox/{fontstack}/{range}.pbf",
  sources: { tiles: { type: "raster", url: "mapbox://mapbox.e2e", tileSize: 256 } },
  layers: [
    { id: "background", type: "background", paint: { "background-color": "#0b0e14" } },
    { id: "tiles", type: "raster", source: "tiles" },
  ],
};

export async function fulfilMapbox(route: Route, url: URL): Promise<boolean> {
  const cors = { "Access-Control-Allow-Origin": "*" };
  if (url.hostname === "events.mapbox.com") {
    await route.fulfill({ status: 204, headers: cors });
  } else if (url.hostname !== "api.mapbox.com" && !url.hostname.endsWith(".tiles.mapbox.com")) {
    return false;
  } else if (url.pathname.startsWith("/styles/")) {
    await route.fulfill({ json: STYLE, headers: cors });
  } else if (url.pathname.startsWith("/search/geocode/")) {
    await route.fulfill({
      headers: cors,
      json: { type: "FeatureCollection", features: [{ type: "Feature", properties: {}, geometry: { type: "Point", coordinates: [149.23, -35.35] } }] },
    });
  } else if (url.pathname === "/v4/mapbox.e2e.json") {
    await route.fulfill({
      headers: cors,
      // The scheme and host real TileJSON still names; Mapbox GL rewrites it.
      json: { tilejson: "2.2.0", minzoom: 0, maxzoom: 22, tiles: ["http://a.tiles.mapbox.com/v4/mapbox.e2e/{z}/{x}/{y}.png"] },
    });
  } else if (url.pathname.startsWith("/fonts/")) {
    await route.fulfill({ status: 200, body: "", contentType: "application/x-protobuf", headers: cors });
  } else {
    await route.fulfill({ status: 200, body: PIXEL, contentType: "image/png", headers: cors });
  }
  return true;
}
