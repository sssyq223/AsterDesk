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
