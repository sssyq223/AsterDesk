/**
 * Turning a site's own icon into something the work-panel browser may render.
 *
 * The browser chrome is a plugin view, and every plugin view runs under an
 * egress allowlist that cancels any request outside its declared `net.domains`.
 * `pi.browser` declares none, so `<img src="https://site/favicon.ico">` inside
 * that view is cancelled and every tile falls back to its initial. `data:` URLs
 * are a local scheme and pass untouched, so the main process - which has no
 * such allowlist - reads the bytes and inlines them.
 *
 * The MIME type is sniffed from the bytes rather than trusted from the response
 * header: `favicon.ico` is routinely served as `image/vnd.microsoft.icon`,
 * `image/x-icon` or `application/octet-stream`, and a wrong type would be
 * rejected downstream. Sniffing also means only real images are inlined.
 */

/**
 * Upper bound for an inlined icon. Real favicons are 1-8 KB; the cap keeps a
 * hostile or misconfigured response from bloating the renderer and history
 * file, and stays well inside the 64 KB a stored favicon may occupy.
 */
export const MAX_FAVICON_BYTES = 32 * 1024;

/** True when a stored favicon still points at the network. */
export function isRemoteFavicon(value: string): boolean {
  return /^https?:/i.test(value);
}

/** Identify an image from its magic bytes, ignoring the declared header. */
/**
 * The origin a page belongs to, used to guess its well-known icon location.
 *
 * A history entry frequently has no recorded icon: `page-favicon-updated` only
 * fires for pages that declare one, and a short visit can finish loading before
 * it does. Those entries fall back to `<origin>/favicon.ico`, which is where
 * every site serves an icon by convention.
 */
export function faviconOrigin(pageUrl: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(pageUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  return parsed.origin;
}

/** Identify an image from its magic bytes, ignoring the declared header. */
export function sniffIconMime(bytes: Uint8Array): string | undefined {
  const at = (index: number) => bytes[index];
  if (
    bytes.length >= 8 &&
    at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47
  ) {
    return "image/png";
  }
  if (bytes.length >= 3 && at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 6 &&
    at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x38
  ) {
    return "image/gif";
  }
  if (
    bytes.length >= 12 &&
    at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 &&
    at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50
  ) {
    return "image/webp";
  }
  // ICO: reserved 0, type 1, then the image count.
  if (
    bytes.length >= 4 &&
    at(0) === 0x00 && at(1) === 0x00 && at(2) === 0x01 && at(3) === 0x00
  ) {
    return "image/x-icon";
  }
  return undefined;
}

/**
 * A `data:` URL the plugin view may render, or `undefined` when the bytes are
 * not a supported image or are too large to inline.
 */
export function faviconDataUrl(bytes: Uint8Array): string | undefined {
  if (bytes.length === 0 || bytes.length > MAX_FAVICON_BYTES) return undefined;
  const mime = sniffIconMime(bytes);
  if (!mime) return undefined;
  return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
}
