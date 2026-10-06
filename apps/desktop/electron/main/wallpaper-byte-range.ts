export type WallpaperByteRange = {
  start: number;
  end: number;
};

/**
 * Parse one RFC 9110 byte range. Wallpaper videos only need a single range;
 * multipart responses are deliberately rejected instead of being approximated.
 */
export function parseWallpaperByteRange(value: string, size: number): WallpaperByteRange | null {
  if (!Number.isSafeInteger(size) || size <= 0) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2])) return null;

  if (!match[1]) {
    const suffixLength = Number(match[2]);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return null;
    return {
      start: Math.max(0, size - suffixLength),
      end: size - 1,
    };
  }

  const start = Number(match[1]);
  const requestedEnd = match[2] ? Number(match[2]) : size - 1;
  if (
    !Number.isSafeInteger(start)
    || !Number.isSafeInteger(requestedEnd)
    || start < 0
    || requestedEnd < start
    || start >= size
  ) return null;

  return {
    start,
    end: Math.min(requestedEnd, size - 1),
  };
}

/** Build a streaming response suitable for Chromium image and video clients. */
export function createWallpaperFileResponse(
  request: Request,
  absolutePath: string,
  contentType: string,
): Response | null {
  let size: number;
  try {
    size = statSync(absolutePath).size;
  } catch {
    return null;
  }
  const commonHeaders = {
    "content-type": contentType,
    "cache-control": "no-store",
    "access-control-allow-origin": "*",
    "accept-ranges": "bytes",
    "x-content-type-options": "nosniff",
  };
  const rangeHeader = request.headers.get("range");
  if (rangeHeader) {
    const range = parseWallpaperByteRange(rangeHeader, size);
    if (!range) {
      return new Response(null, {
        status: 416,
        headers: { ...commonHeaders, "content-range": `bytes */${size}` },
      });
    }
    const length = range.end - range.start + 1;
    const body = request.method === "HEAD"
      ? null
      : Readable.toWeb(createReadStream(absolutePath, { start: range.start, end: range.end })) as ReadableStream<Uint8Array>;
    return new Response(body, {
      status: 206,
      headers: {
        ...commonHeaders,
        "content-length": String(length),
        "content-range": `bytes ${range.start}-${range.end}/${size}`,
      },
    });
  }
  const body = request.method === "HEAD"
    ? null
    : Readable.toWeb(createReadStream(absolutePath)) as ReadableStream<Uint8Array>;
  return new Response(body, {
    status: 200,
    headers: { ...commonHeaders, "content-length": String(size) },
  });
}
import { createReadStream, statSync } from "node:fs";
import { Readable } from "node:stream";
