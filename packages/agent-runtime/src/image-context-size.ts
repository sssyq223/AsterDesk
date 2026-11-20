import type { Context } from "@earendil-works/pi-ai";

/**
 * Preserve the cached-summary JSON sizing heuristic without allocating a JSON
 * copy of every image. Only the sizing projection omits data; requests and
 * durable originals are untouched. Count escaped/non-ASCII code units exactly
 * (including malformed payloads), so capacity decisions remain unchanged.
 */
export function imageContextJsonSize(context: Context): { length: number; nonAscii: number } {
  let imageLength = 0;
  let imageNonAscii = 0;
  const metadata = JSON.stringify(context, function (key, value: unknown) {
    if (key !== "data" || typeof value !== "string" || this?.type !== "image" ||
        typeof this.mimeType !== "string") return value;
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      if (code === 34 || code === 92 || [8, 9, 10, 12, 13].includes(code)) imageLength += 2;
      else if (code < 32) imageLength += 6;
      else if (code >= 0xd800 && code <= 0xdbff &&
          value.charCodeAt(i + 1) >= 0xdc00 && value.charCodeAt(i + 1) <= 0xdfff) {
        imageLength += 2;
        imageNonAscii += 2;
        i++;
      } else if (code >= 0xd800 && code <= 0xdfff) imageLength += 6;
      else {
        imageLength++;
        if (code > 127) imageNonAscii++;
      }
    }
    return "";
  });
  let nonAscii = imageNonAscii;
  for (let i = 0; i < metadata.length; i++) {
    if (metadata.charCodeAt(i) > 127) nonAscii++;
  }
  return { length: metadata.length + imageLength, nonAscii };
}
