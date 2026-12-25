// IDR033 has a 128 km radius. The wider 2:1 map spans roughly 580 × 290 km
// at zoom 8, keeping the Sydney, Hunter and Southern Highlands stations visible.
export const radarZoom = 8;
export const radarImageSize = 512;
export const radarCenter = { lat: -34.264, lon: 150.874 };
export const mapCenter = { lat: -33.88, lon: 150.82 };
// Include the Southern Highlands, Sydney and Hunter stations in one view.
export const mapWorldWidth = 1152;
export const mapWorldHeight = 576;

const worldSize = 256 * 2 ** radarZoom;
const centerX = (radarCenter.lon + 180) / 360 * worldSize;
const centerSine = Math.sin(radarCenter.lat * Math.PI / 180);
const centerY = (0.5 - Math.log((1 + centerSine) / (1 - centerSine)) / (4 * Math.PI)) * worldSize;
const viewX = (mapCenter.lon + 180) / 360 * worldSize;
const viewSine = Math.sin(mapCenter.lat * Math.PI / 180);
const viewY = (0.5 - Math.log((1 + viewSine) / (1 - viewSine)) / (4 * Math.PI)) * worldSize;

export function mapPixelToGeo(x: number, y: number) {
  const worldX = viewX + (x - 0.5) * mapWorldWidth;
  const worldY = viewY + (y - 0.5) * mapWorldHeight;
  return {
    lat: Math.atan(Math.sinh(Math.PI * (1 - 2 * worldY / worldSize))) * 180 / Math.PI,
    lon: worldX / worldSize * 360 - 180,
  };
}

export function geoToMapPercent(lat: number, lon: number) {
  const sine = Math.sin(lat * Math.PI / 180);
  const x = (lon + 180) / 360 * worldSize;
  const y = (0.5 - Math.log((1 + sine) / (1 - sine)) / (4 * Math.PI)) * worldSize;
  return { left: (x - viewX + mapWorldWidth / 2) / mapWorldWidth * 100, top: (y - viewY + mapWorldHeight / 2) / mapWorldHeight * 100 };
}

export const radarImagePlacement = {
  left: (centerX - viewX + (mapWorldWidth - radarImageSize) / 2) / mapWorldWidth * 100,
  top: (centerY - viewY + (mapWorldHeight - radarImageSize) / 2) / mapWorldHeight * 100,
  width: radarImageSize / mapWorldWidth * 100,
  height: radarImageSize / mapWorldHeight * 100,
};

/** The Mapbox zoom (512px tiles) at which a map this many pixels wide shows exactly this view. */
export const mapboxZoom = (width: number) => Math.log2(width * worldSize / mapWorldWidth / 512);

/** Far enough inside the view for a wind marker to be drawn whole. */
export function inMapView(lat: number, lon: number): boolean {
  const { left, top } = geoToMapPercent(lat, lon);
  return left >= 2 && left <= 98 && top >= 7 && top <= 94;
}
