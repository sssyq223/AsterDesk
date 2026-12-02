/**
 * Whether the artwork is a dark or a light backdrop.
 *
 * Wallpaper mode has two independent decisions that were previously welded to
 * one: the day/night theme picks the app surfaces, while the picture decides what
 * the text actually sits on. Following the theme for both meant the ink had to
 * agree with a photo nobody had inspected — a bright scene under a light theme
 * put dark text on the bright patch and white-on-white on the rest, and the only
 * cure was toggling the theme until the ink happened to match.
 *
 * The sample is the same 48x48 frame the letterbox colour uses, so the caller
 * pays for one decode and one pass over the pixels.
 */
export type WallpaperPolarity = "light" | "dark";

/**
 * Relative-luminance crossover between the two ink scales.
 *
 * Both scales target 4.5:1 against their own floor: dark ink (#202124, about
 * 0.014) needs a backdrop around 0.21, light ink (#f7f8fa, about 0.95) needs one
 * under roughly 0.19. 0.22 sits just above the crossover so a mid-tone frame
 * lands on the darker ink, which degrades more gracefully over a photo than
 * white ink on a light patch does.
 */
const POLARITY_LUMINANCE_THRESHOLD = 0.22;

export function wallpaperPolarity(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): WallpaperPolarity | null {
  if (width <= 0 || height <= 0 || pixels.length < width * height * 4) return null;
  const channel = (value: number) => {
    const scaled = value / 255;
    return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4;
  };
  let total = 0;
  let counted = 0;
  for (let index = 0; index < width * height; index += 1) {
    const offset = index * 4;
    if ((pixels[offset + 3] ?? 0) < 128) continue;
    total += 0.2126 * channel(pixels[offset] ?? 0)
      + 0.7152 * channel(pixels[offset + 1] ?? 0)
      + 0.0722 * channel(pixels[offset + 2] ?? 0);
    counted += 1;
  }
  if (counted === 0) return null;
  return total / counted >= POLARITY_LUMINANCE_THRESHOLD ? "light" : "dark";
}
type ColorBucket = {
  count: number;
  red: number;
  green: number;
  blue: number;
};

/**
 * Find the dominant color around a wallpaper's perimeter. Contain mode uses it
 * for letterboxing, so the uncovered area belongs to the image palette instead
 * of becoming a hard-coded black strip.
 */
export function dominantWallpaperEdgeColor(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
): string | null {
  if (width <= 0 || height <= 0 || pixels.length < width * height * 4) return null;
  const edgeDepth = Math.max(1, Math.floor(Math.min(width, height) / 8));
  const buckets = new Map<number, ColorBucket>();

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      if (x >= edgeDepth && x < width - edgeDepth && y >= edgeDepth && y < height - edgeDepth) continue;
      const offset = (y * width + x) * 4;
      if ((pixels[offset + 3] ?? 0) < 128) continue;
      const red = pixels[offset] ?? 0;
      const green = pixels[offset + 1] ?? 0;
      const blue = pixels[offset + 2] ?? 0;
      const key = (red >> 5) << 6 | (green >> 5) << 3 | (blue >> 5);
      const bucket = buckets.get(key) ?? { count: 0, red: 0, green: 0, blue: 0 };
      bucket.count += 1;
      bucket.red += red;
      bucket.green += green;
      bucket.blue += blue;
      buckets.set(key, bucket);
    }
  }

  let dominant: ColorBucket | null = null;
  for (const bucket of buckets.values()) {
    if (!dominant || bucket.count > dominant.count) dominant = bucket;
  }
  if (!dominant?.count) return null;
  return `rgb(${Math.round(dominant.red / dominant.count)} ${Math.round(dominant.green / dominant.count)} ${Math.round(dominant.blue / dominant.count)})`;
}
