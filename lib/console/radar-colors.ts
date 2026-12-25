// Xweather's raster rain colours run from green through yellow/red to purple.
// Translate those colour bands to the familiar Australian radar sequence while
// leaving the source image's transparency and rain footprint intact.
const rainColours = {
  lightBlue: [109, 224, 244],
  blue: [59, 133, 233],
  green: [92, 216, 112],
  yellow: [250, 222, 93],
  orange: [255, 151, 71],
  red: [239, 69, 75],
  black: [30, 20, 28],
} as const;

export function recolorRadarPixels(pixels: Uint8Array) {
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] === 0) continue;
    const red = pixels[index], green = pixels[index + 1], blue = pixels[index + 2];
    const maximum = Math.max(red, green, blue), minimum = Math.min(red, green, blue);
    const difference = maximum - minimum;
    if (difference < 16) {
      if (minimum < 220) continue;
      [pixels[index], pixels[index + 1], pixels[index + 2]] = rainColours.black;
      continue;
    }
    let hue = maximum === red ? ((green - blue) / difference) % 6
      : maximum === green ? (blue - red) / difference + 2
      : (red - green) / difference + 4;
    hue = (hue * 60 + 360) % 360;
    const colour = hue >= 260 && hue < 345 ? rainColours.black
      : hue < 20 || hue >= 345 ? rainColours.red
      : hue < 40 ? rainColours.orange
      : hue < 65 ? rainColours.yellow
      : hue < 90 ? rainColours.green
      : hue < 165 ? rainColours.blue
      : rainColours.lightBlue;
    [pixels[index], pixels[index + 1], pixels[index + 2]] = colour;
  }
  return pixels;
}
